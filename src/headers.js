export const HEADER_PRESETS = Object.freeze([
  {
    id: "none",
    name: "Default (None)",
    headers: Object.freeze({}),
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    version: "0.169.0",
    headers: Object.freeze({
      "User-Agent": "codex_cli_rs/0.169.0",
      originator: "codex_cli_rs",
    }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    version: "1.19.6",
    headers: Object.freeze({
      "User-Agent": "opencode/1.19.6",
      originator: "opencode",
    }),
  },
  {
    id: "cline",
    name: "Cline",
    version: "4.1.26",
    headers: Object.freeze({
      "User-Agent": "Cline/4.1.26",
      "HTTP-Referer": "https://cline.bot",
      "X-Title": "Cline",
    }),
  },
  {
    id: "roo-code",
    name: "Roo Code",
    version: "3.53.0",
    headers: Object.freeze({
      "User-Agent": "RooCode/3.53.0",
      "HTTP-Referer": "https://github.com/RooVetGit/Roo-Cline",
      "X-Title": "Roo Code",
    }),
  },
  {
    id: "custom",
    name: "Custom",
    headers: Object.freeze({}),
  },
]);

export const VALID_HEADER_PRESET_IDS = Object.freeze(HEADER_PRESETS.map((p) => p.id));

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "content-type",
  "accept",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "upgrade",
  "anthropic-version",
  "anthropic-beta",
]);

export function isForbiddenHeaderName(name) {
  const low = String(name || "").trim().toLowerCase();
  if (!low) return true;
  if (low === "__proto__" || low === "constructor" || low === "prototype") return true;
  if (low.startsWith("x-magpie-")) return true;
  return FORBIDDEN_HEADERS.has(low);
}

export function normalizeHeaderPresetId(raw, fallback = "none") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_HEADER_PRESET_IDS.includes(s)) return s;
  return VALID_HEADER_PRESET_IDS.includes(fallback) ? fallback : "none";
}

export function getHeaderPreset(id) {
  const norm = normalizeHeaderPresetId(id, "none");
  return HEADER_PRESETS.find((p) => p.id === norm) || HEADER_PRESETS[0];
}

export function parseCustomHeaders(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { headers: {}, error: null };
  }

  let pairs = [];
  if (typeof raw === "object" && !Array.isArray(raw)) {
    pairs = Object.entries(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { headers: {}, error: null };
    if (trimmed.length > 4096) {
      return { headers: {}, error: "自定义请求头内容过长（最多 4096 字符）" };
    }
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { headers: {}, error: "自定义请求头 JSON 必须为键值对对象" };
        }
        pairs = Object.entries(parsed);
      } catch (err) {
        return { headers: {}, error: `自定义请求头 JSON 格式错误：${err?.message || err}` };
      }
    } else {
      const lines = trimmed.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        const colon = line.indexOf(":");
        if (colon <= 0) {
          return { headers: {}, error: `第 ${i + 1} 行格式无效，请使用 "Header-Name: value" 格式` };
        }
        pairs.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
      }
    }
  } else {
    return { headers: {}, error: "自定义请求头格式无效" };
  }

  if (pairs.length > 20) {
    return { headers: {}, error: "自定义请求头最多配置 20 项" };
  }

  const out = {};
  const seenLower = new Map();
  for (const [rawKey, rawVal] of pairs) {
    const key = String(rawKey || "").trim();
    const val = String(rawVal ?? "").trim();
    if (!HEADER_NAME_RE.test(key)) {
      return { headers: {}, error: `请求头名称无效：${key || "(空)"}` };
    }
    if (isForbiddenHeaderName(key)) {
      return { headers: {}, error: `出于安全限制，不允许自定义请求头：${key}` };
    }
    if (/[\r\n\0]/.test(val) || val.length > 1024) {
      return { headers: {}, error: `请求头 ${key} 的值包含非法换行符或过长` };
    }
    const low = key.toLowerCase();
    if (seenLower.has(low)) delete out[seenLower.get(low)];
    seenLower.set(low, key);
    out[key] = val;
  }

  return { headers: out, error: null };
}

export function resolveRequestHeaders({ headerPreset = "none", customHeaders = "" } = {}) {
  const presetId = normalizeHeaderPresetId(headerPreset, "none");
  if (presetId === "none") {
    return { presetId: "none", headers: {}, error: null };
  }
  if (presetId === "custom") {
    const parsed = parseCustomHeaders(customHeaders);
    return { presetId: "custom", headers: parsed.headers, error: parsed.error };
  }
  const preset = getHeaderPreset(presetId);
  return { presetId, headers: { ...preset.headers }, error: null };
}
