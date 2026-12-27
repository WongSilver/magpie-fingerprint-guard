import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function defaultUsageLogPath() {
  return process.env.MAGPIE_USAGE_LOG || path.join(os.homedir(), ".config", "magpie", "usage.jsonl");
}

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function readTailLines(filePath, maxBytes = 4 * 1024 * 1024) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return [];
    const readSize = Math.min(stat.size, maxBytes);
    const start = stat.size - readSize;
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      fs.readSync(fd, buf, 0, readSize, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n");
    if (start > 0 && lines.length > 0) lines.shift();
    return lines.filter((l) => l.trim().length > 0);
  } catch {
    return [];
  }
}

function stripModelPrefix(s) {
  const clean = String(s || "").trim();
  const idx = clean.indexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function analyzeUsageTail(
  lines,
  {
    nowMs = Date.now(),
    recentWindowMs = 45 * 60 * 1000,
    baselineWindowMs = 24 * 60 * 60 * 1000,
    spikePercent = 25,
    minRecentSamples = 8,
  } = {},
) {
  const recentCutoff = nowMs - recentWindowMs;
  const baselineCutoff = nowMs - baselineWindowMs;
  const buckets = new Map();
  const peerRecent = new Map();

  for (const line of lines || []) {
    if (!line || !line.includes("200")) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || rec.status !== 200) continue;
    const tMs = Date.parse(rec.t || "");
    if (!Number.isFinite(tMs) || tMs < baselineCutoff) continue;

    const provider = String(rec.provider || "").trim();
    const account = String(rec.providerAccount || "").trim();
    const modelBase = stripModelPrefix(rec.req || rec.model || "");
    if (!provider || !account || !modelBase) continue;

    const accLower = account.toLowerCase();
    const modelLower = modelBase.toLowerCase();
    const key = `${provider}::${accLower}::${modelLower}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        provider,
        account,
        modelBase,
        recentTps: [],
        baselineTps: [],
        recentMoved: 0,
        movedTo: null,
        lastAtMs: 0,
      });
    }
    const b = buckets.get(key);
    if (tMs > b.lastAtMs) b.lastAtMs = tMs;

    const isRecent = tMs >= recentCutoff;
    const served = stripModelPrefix(rec.served || "");
    if (isRecent && served && served.toLowerCase() !== modelLower) {
      b.recentMoved++;
      b.movedTo = served;
    }

    const outTokens = Number(rec.out || 0);
    const flowMs = Number(rec.flow_ms || 0) || Math.max(0, Number(rec.ms || 0) - Number(rec.ttft_ms || 0));
    if (outTokens >= 40 && flowMs >= 300) {
      const tps = (outTokens * 1000) / flowMs;
      if (tps > 1 && tps < 600) {
        if (isRecent) {
          b.recentTps.push(tps);
          const pk = `${provider}::${modelLower}`;
          if (!peerRecent.has(pk)) peerRecent.set(pk, new Map());
          const accMap = peerRecent.get(pk);
          if (!accMap.has(accLower)) accMap.set(accLower, []);
          accMap.get(accLower).push(tps);
        } else {
          b.baselineTps.push(tps);
        }
      }
    }
  }

  const metrics = {};
  const anomalies = [];

  for (const [key, b] of buckets.entries()) {
    const recentMed = median(b.recentTps);
    const ownBaseMed = b.baselineTps.length >= minRecentSamples ? median(b.baselineTps) : null;

    const peerValues = [];
    const accMap = peerRecent.get(`${b.provider}::${b.modelBase.toLowerCase()}`);
    if (accMap) {
      for (const [otherAcc, arr] of accMap.entries()) {
        if (otherAcc !== b.account.toLowerCase()) peerValues.push(...arr);
      }
    }
    const peerBaseMed = peerValues.length >= minRecentSamples ? median(peerValues) : null;
    const baselineMed = ownBaseMed ?? peerBaseMed;
    const baselineSource = ownBaseMed !== null ? "self_24h" : peerBaseMed !== null ? "peers" : null;
    const spikePct = recentMed !== null && baselineMed > 0 ? ((recentMed - baselineMed) / baselineMed) * 100 : null;

    let anomaly = null;
    let reason = "";
    if (b.recentMoved >= 2) {
      anomaly = "model_moved";
      reason = `近期 ${b.recentMoved} 次请求的后端实际模型漂移为 ${b.movedTo}`;
    } else if (b.recentTps.length >= minRecentSamples && spikePct !== null && spikePct >= spikePercent) {
      anomaly = "speed_spike";
      const srcLabel = baselineSource === "self_24h" ? "自身 24h 基线" : "同池账号基线";
      reason = `近期吐字速度 ${recentMed.toFixed(1)} tok/s（较${srcLabel} ${baselineMed.toFixed(1)} tok/s 飙升 +${spikePct.toFixed(1)}% >= ${spikePercent}%）`;
    }

    const summary = {
      provider: b.provider,
      account: b.account,
      modelBase: b.modelBase,
      recentCount: b.recentTps.length,
      recentMedianTps: recentMed !== null ? Number(recentMed.toFixed(1)) : null,
      baselineCount: b.baselineTps.length,
      baselineMedianTps: baselineMed !== null ? Number(baselineMed.toFixed(1)) : null,
      baselineSource,
      spikePct: spikePct !== null ? Number(spikePct.toFixed(1)) : null,
      recentMoved: b.recentMoved,
      movedTo: b.movedTo,
      lastAt: b.lastAtMs ? new Date(b.lastAtMs).toISOString() : null,
      anomaly,
      reason,
    };

    metrics[key] = summary;
    if (anomaly) anomalies.push(summary);
  }

  return { metrics, anomalies };
}

const tailCache = { path: "", mtimeMs: 0, size: 0, maxBytes: 0, lines: [] };

export function scanUsageSpeed(options = {}) {
  const filePath = options.usageLogPath || defaultUsageLogPath();
  const maxBytes = options.maxBytes || 4 * 1024 * 1024;
  let logFound = false;
  let lines = [];
  try {
    if (fs.existsSync(filePath)) {
      logFound = true;
      const stat = fs.statSync(filePath);
      if (
        tailCache.path === filePath &&
        tailCache.mtimeMs === stat.mtimeMs &&
        tailCache.size === stat.size &&
        tailCache.maxBytes === maxBytes
      ) {
        lines = tailCache.lines;
      } else {
        lines = readTailLines(filePath, maxBytes);
        tailCache.path = filePath;
        tailCache.mtimeMs = stat.mtimeMs;
        tailCache.size = stat.size;
        tailCache.maxBytes = maxBytes;
        tailCache.lines = lines;
      }
    }
  } catch {
    lines = [];
  }
  return { logFound, ...analyzeUsageTail(lines, options) };
}
