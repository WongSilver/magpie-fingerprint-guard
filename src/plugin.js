import { ConfigStore, DEFAULT_FINGERPRINT_PORT, DEFAULT_PORT } from "./config.js";
import { GuardEngine } from "./engine.js";
import { FingerprintPluginClient } from "./fingerprint-client.js";
import { MagpieClient } from "./magpie-client.js";
import { startGuardServer } from "./server.js";
import { StateStore } from "./storage.js";

function parsePort(val, fallback) {
  const n = Number(val);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

async function isCompatibleServiceRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/_guard/health`, {
      signal: AbortSignal.timeout(1200),
      redirect: "error",
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.ok === true && data?.app === "magpie-fingerprint-guard";
  } catch {
    return false;
  }
}

export async function startGuardService(options = {}) {
  const port = parsePort(options.port ?? process.env.MAGPIE_GUARD_PORT, DEFAULT_PORT);
  const fingerprintPort = parsePort(
    options.fingerprintPort ?? process.env.MAGPIE_FINGERPRINT_PORT,
    DEFAULT_FINGERPRINT_PORT,
  );
  const dataDir = options.dataDir;

  let srv = null;
  let engine = null;
  let closed = false;
  let booting = null;
  let lastErrMsg = "";

  const ensureRunning = async () => {
    if (closed || srv) return;
    if (await isCompatibleServiceRunning(port)) return;

    const configStore = new ConfigStore(dataDir);
    const stateStore = new StateStore(dataDir);
    const fpClient = new FingerprintPluginClient({
      getConfig: () => configStore.get(),
      defaultPort: fingerprintPort,
    });
    const magpieClient = new MagpieClient({
      getConfig: () => configStore.get(),
    });
    const eng = new GuardEngine({
      configStore,
      stateStore,
      fpClient,
      magpieClient,
    });

    try {
      const started = await startGuardServer({
        port,
        configStore,
        stateStore,
        fpClient,
        magpieClient,
        engine: eng,
      });
      if (closed) {
        eng.stop();
        await started.close();
        return;
      }
      srv = started;
      engine = eng;
      engine.start();
    } catch (err) {
      eng.stop();
      if (err?.code === "EADDRINUSE" && (await isCompatibleServiceRunning(port))) {
        return;
      }
      throw err;
    }
  };

  const triggerEnsure = () => {
    if (!booting) {
      booting = ensureRunning().finally(() => {
        booting = null;
      });
    }
    return booting;
  };

  await triggerEnsure();

  const recoveryTimer = setInterval(() => {
    triggerEnsure()
      .then(() => {
        lastErrMsg = "";
      })
      .catch((err) => {
        const msg = err?.message || String(err);
        if (msg !== lastErrMsg) {
          console.warn(`[fingerprint-guard] Service recovery: ${msg}`);
          lastErrMsg = msg;
        }
      });
  }, 5000);
  if (typeof recoveryTimer.unref === "function") recoveryTimer.unref();

  return {
    get port() {
      return srv?.port ?? port;
    },
    get role() {
      return srv ? "owner" : "attached";
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(recoveryTimer);
      await booting;
      engine?.stop();
      await srv?.close();
      engine = null;
      srv = null;
    },
  };
}

let singletonPromise;

const plugin = {
  id: "magpie-fingerprint-guard",
  server: async (_ctx, options = {}) => {
    singletonPromise ??= startGuardService(options).catch((err) => {
      singletonPromise = undefined;
      throw err;
    });
    await singletonPromise;
    return {};
  },
};

export default plugin;
