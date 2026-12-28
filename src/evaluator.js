import { stripProviderPrefix } from "./config.js";

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

export function isModelMatch(expectedModel, prediction, predictionName = "", allowedPredictions = []) {
  const expectedBase = norm(stripProviderPrefix(expectedModel));
  const expectedFull = norm(expectedModel);
  const pred = norm(prediction);
  const predName = norm(predictionName);

  if (!pred) return false;
  if (pred === expectedBase || pred === expectedFull) return true;
  if (predName && (predName === expectedBase || predName === expectedFull)) return true;

  if (predName.includes("/")) {
    const parts = predName.split("/").map(norm).filter(Boolean);
    if (parts.includes(expectedBase)) return true;
    const prefixMatch = parts[0]?.match(/^([a-z]+-)/);
    if (prefixMatch) {
      const prefix = prefixMatch[1];
      for (const p of parts.slice(1)) {
        if (!p.startsWith(prefix) && `${prefix}${p}` === expectedBase) return true;
      }
    }
  }

  for (const allow of allowedPredictions || []) {
    const a = norm(allow);
    if (a && (a === pred || a === predName || stripProviderPrefix(a) === pred)) return true;
  }
  return false;
}

export function makeErrorEvaluation(expectedModel, reason, extra = {}) {
  return {
    verdict: "error",
    jobId: "",
    expectedModel,
    expectedBase: stripProviderPrefix(expectedModel),
    prediction: null,
    predictionName: null,
    probability: null,
    decision: null,
    topCandidates: [],
    provenanceMismatch: false,
    responseModels: [],
    reason,
    ...extra,
  };
}

export function evaluateFingerprintJob(job, expectedModel, { confidenceThreshold = 85, allowedPredictions = [] } = {}) {
  const jobId = job?.id || "";
  const result = Array.isArray(job?.results) ? job.results[0] : null;
  const provenanceMismatch = Boolean(result?.provenance?.some((p) => p?.mismatch));
  const responseModels = [...new Set((result?.samples || []).map((s) => s?.response_model).filter(Boolean))];

  if (!job || job.state !== "completed" || !result || result.state !== "completed") {
    const samples = Array.isArray(result?.samples) ? result.samples : [];
    const okSamples = samples.filter((s) => s?.state === "complete" || s?.state === "truncated").length;
    const sampleErrs = [...new Set(samples.map((s) => String(s?.error || "").trim()).filter(Boolean))];
    let errMsg = result?.error || job?.error || "";
    if (!errMsg && sampleErrs.length > 0) {
      errMsg = `采样部分失败 (${okSamples}/${samples.length} 成功)：${sampleErrs.slice(0, 2).join("；")}`;
    } else if (!errMsg) {
      errMsg = `检测未完成 (job=${job?.state || "unknown"}, target=${result?.state || "none"})`;
    }
    const partialPred = result?.analysis?.decision === "partial" ? result?.analysis?.prediction : null;
    if (partialPred) errMsg += `（已有样本偏向 ${partialPred}）`;

    return makeErrorEvaluation(expectedModel, errMsg, {
      jobId,
      prediction: partialPred,
      predictionName: result?.analysis?.prediction_name || partialPred,
      decision: result?.analysis?.decision || null,
      provenanceMismatch,
      responseModels,
    });
  }

  const analysis = result.analysis;
  const resultsList = Array.isArray(analysis?.results) ? analysis.results : [];
  const top = resultsList[0] || null;
  const prediction = analysis?.prediction || top?.model || null;
  const predictionName = analysis?.prediction_name || top?.display_name || prediction;
  const probability = Number.isFinite(Number(top?.probability)) ? Number(top.probability) : null;
  const topCandidates = resultsList.slice(0, 3).map((r) => ({
    model: r.model,
    displayName: r.display_name || r.model,
    probability: Number(r.probability || 0),
    score: Number(r.score || 0),
  }));

  const base = {
    jobId,
    expectedModel,
    expectedBase: stripProviderPrefix(expectedModel),
    prediction,
    predictionName,
    probability,
    decision: analysis?.decision || "unscored",
    topCandidates,
    provenanceMismatch,
    responseModels,
  };

  if (!analysis || analysis.decision !== "scored" || !prediction) {
    return { ...base, verdict: "uncertain", reason: `指纹未能给出有效评分 (decision=${analysis?.decision || "none"})` };
  }

  const pct = probability !== null ? probability * 100 : 0;
  if (isModelMatch(expectedModel, prediction, predictionName, allowedPredictions)) {
    return { ...base, verdict: "ok", reason: `指纹一致：${prediction} (${pct.toFixed(2)}%)` };
  }
  if (pct >= confidenceThreshold) {
    return {
      ...base,
      verdict: "degraded",
      reason: `疑似模型替换/降智：预期 ${base.expectedBase}，实际指纹 ${prediction} (${pct.toFixed(2)}% >= ${confidenceThreshold}%)`,
    };
  }
  return {
    ...base,
    verdict: "uncertain",
    reason: `预测为 ${prediction}，但置信度 ${pct.toFixed(2)}% 低于阈值 ${confidenceThreshold}%，暂不判定降智`,
  };
}

export function buildJobDetailRecord(job, evaluation, meta = {}) {
  const id = String(meta.id || evaluation?.jobId || job?.id || "").trim();
  if (!id) return null;
  const targetRes = Array.isArray(job?.results) ? job.results[0] : null;
  const challenges = Array.isArray(targetRes?.challenges) ? targetRes.challenges : [];
  const rawSamples = Array.isArray(targetRes?.samples) ? targetRes.samples : [];
  const samples = rawSamples.map((s, idx) => ({
    index: idx + 1,
    state: s?.state || "unknown",
    prompt: typeof s?.prompt === "string" && s.prompt ? s.prompt : String(challenges[idx]?.prompt || ""),
    rawText: typeof s?.raw_text === "string" ? s.raw_text : typeof s?.rawText === "string" ? s.rawText : "",
    text: typeof s?.text === "string" ? s.text : "",
    count: Number.isFinite(Number(s?.count)) ? Number(s.count) : 0,
    expected: Number.isFinite(Number(s?.expected_count ?? s?.expected)) ? Number(s.expected_count ?? s.expected) : 0,
    firstByteMs: s?.first_byte_ms ?? s?.firstByteMs ?? null,
    responseModel: s?.response_model || s?.responseModel || null,
    responseId: s?.response_id || s?.responseId || null,
    error: s?.error || null,
  }));

  const createdMs = Date.parse(job?.createdAt || "");
  const finishedMs = Date.parse(job?.finishedAt || "");
  const durationMs = Number.isFinite(meta.durationMs)
    ? meta.durationMs
    : Number.isFinite(createdMs) && Number.isFinite(finishedMs) && finishedMs >= createdMs
      ? finishedMs - createdMs
      : null;

  return {
    id,
    at: meta.at || job?.finishedAt || new Date().toISOString(),
    startedAt: job?.createdAt || null,
    durationMs,
    kind: meta.kind || "check",
    provider: meta.provider || "",
    account: meta.account || "",
    model: meta.model || evaluation?.expectedModel || "",
    api: targetRes?.api || meta.api || "auto",
    bankBuiltAt: job?.bank?.builtAt || null,
    sdkVersion: job?.bank?.sdk || null,
    verdict: meta.verdict || evaluation?.verdict || "error",
    prediction: evaluation?.prediction || null,
    predictionName: evaluation?.predictionName || null,
    probability: evaluation?.probability ?? null,
    reason: meta.reason || evaluation?.reason || "",
    topCandidates: Array.isArray(evaluation?.topCandidates) ? evaluation.topCandidates : [],
    samples,
  };
}
