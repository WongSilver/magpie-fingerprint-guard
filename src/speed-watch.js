import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripProviderPrefix } from "./config.js";

const DEFAULT_TAIL_MAX_BYTES = 4 * 1024 * 1024;
const MAX_TAIL_CACHE_ENTRIES = 4;
const tailCache = new Map();

function getCachedTail(filePath, maxBytes, stat) {
  const key = `${filePath}::${maxBytes}`;
  const entry = tailCache.get(key);
  if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
    return entry.records;
  }
  return null;
}

function setCachedTail(filePath, maxBytes, stat, records) {
  const key = `${filePath}::${maxBytes}`;
  if (tailCache.has(key)) tailCache.delete(key);
  else if (tailCache.size >= MAX_TAIL_CACHE_ENTRIES) {
    const oldest = tailCache.keys().next().value;
    if (oldest) tailCache.delete(oldest);
  }
  tailCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, records });
}

export function defaultUsageLogPath() {
  return process.env.MAGPIE_USAGE_LOG || path.join(os.homedir(), ".config", "magpie", "usage.jsonl");
}

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function splitTailBuffer(buf, start) {
  const lines = buf.toString("utf8").split("\n");
  if (start > 0 && lines.length > 0) lines.shift();
  return lines.filter((l) => l.trim().length > 0);
}

export function readTailLines(filePath, maxBytes = DEFAULT_TAIL_MAX_BYTES) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return [];
    const readSize = Math.min(stat.size, maxBytes);
    const start = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      const bytesRead = fs.readSync(fd, buf, 0, readSize, start);
      return splitTailBuffer(bytesRead < readSize ? buf.subarray(0, bytesRead) : buf, start);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export async function readTailLinesAsync(filePath, maxBytes = DEFAULT_TAIL_MAX_BYTES) {
  try {
    const fh = await fsp.open(filePath, "r");
    try {
      const stat = await fh.stat();
      if (stat.size === 0) return [];
      const readSize = Math.min(stat.size, maxBytes);
      const start = stat.size - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, start);
      return splitTailBuffer(bytesRead < readSize ? buf.subarray(0, bytesRead) : buf, start);
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

function parseUsageLines(lines) {
  const records = [];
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
    if (!Number.isFinite(tMs)) continue;
    const provider = String(rec.provider || "").trim();
    const account = String(rec.providerAccount || "").trim();
    const modelBase = stripProviderPrefix(rec.req || rec.model || "");
    if (!provider || !account || !modelBase) continue;
    const outTokens = Number(rec.out || 0);
    const flowMs = Number(rec.flow_ms || 0) || Math.max(0, Number(rec.ms || 0) - Number(rec.ttft_ms || 0));
    const tps = outTokens >= 40 && flowMs >= 300 ? (outTokens * 1000) / flowMs : null;
    records.push({
      tMs,
      provider,
      account,
      accLower: account.toLowerCase(),
      modelBase,
      modelLower: modelBase.toLowerCase(),
      served: stripProviderPrefix(rec.served || ""),
      tps: tps !== null && tps > 1 && tps < 600 ? tps : null,
    });
  }
  return records;
}

function analyzeParsedRecords(
  records,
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

  for (const rec of records || []) {
    if (rec.tMs < baselineCutoff) continue;

    const key = `${rec.provider}::${rec.accLower}::${rec.modelLower}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        provider: rec.provider,
        account: rec.account,
        modelBase: rec.modelBase,
        recentTps: [],
        baselineTps: [],
        recentMoved: 0,
        movedTo: null,
        lastAtMs: 0,
      });
    }
    const b = buckets.get(key);
    if (rec.tMs > b.lastAtMs) b.lastAtMs = rec.tMs;

    const isRecent = rec.tMs >= recentCutoff;
    if (isRecent && rec.served && rec.served.toLowerCase() !== rec.modelLower) {
      b.recentMoved++;
      b.movedTo = rec.served;
    }

    if (rec.tps !== null) {
      if (isRecent) {
        b.recentTps.push(rec.tps);
        const pk = `${rec.provider}::${rec.modelLower}`;
        if (!peerRecent.has(pk)) peerRecent.set(pk, new Map());
        const accMap = peerRecent.get(pk);
        if (!accMap.has(rec.accLower)) accMap.set(rec.accLower, []);
        accMap.get(rec.accLower).push(rec.tps);
      } else {
        b.baselineTps.push(rec.tps);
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

export function analyzeUsageTail(lines, options = {}) {
  return analyzeParsedRecords(parseUsageLines(lines), options);
}

export function scanUsageSpeed(options = {}) {
  const filePath = options.usageLogPath || defaultUsageLogPath();
  const maxBytes = options.maxBytes ?? DEFAULT_TAIL_MAX_BYTES;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { logFound: false, metrics: {}, anomalies: [] };
  }
  let records = getCachedTail(filePath, maxBytes, stat);
  if (!records) {
    records = parseUsageLines(readTailLines(filePath, maxBytes));
    setCachedTail(filePath, maxBytes, stat, records);
  }
  return { logFound: true, ...analyzeParsedRecords(records, options) };
}

export async function scanUsageSpeedAsync(options = {}) {
  const filePath = options.usageLogPath || defaultUsageLogPath();
  const maxBytes = options.maxBytes ?? DEFAULT_TAIL_MAX_BYTES;
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return { logFound: false, metrics: {}, anomalies: [] };
  }
  let records = getCachedTail(filePath, maxBytes, stat);
  if (!records) {
    records = parseUsageLines(await readTailLinesAsync(filePath, maxBytes));
    setCachedTail(filePath, maxBytes, stat, records);
  }
  return { logFound: true, ...analyzeParsedRecords(records, options) };
}
