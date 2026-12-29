import { ConfigStore, DEFAULT_PORT } from "./config.js";
import { GuardEngine } from "./engine.js";
import { LocalFingerprintDetector } from "./local-detector.js";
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
  const dataDir = options.dataDir;
  const pluginAutoCheckBank = typeof options.autoCheckBank === "boolean" ? options.autoCheckBank : undefined;

  let srv = null;
  let engine = null;
  let detector = null;
  let closed = false;
  let booting = null;
  let lastErrMsg = "";

  const ensureRunning = async () => {
    if (closed || srv) return;
    if (await isCompatibleServiceRunning(port)) return;

    const configStore = new ConfigStore(dataDir);
    if (pluginAutoCheckBank !== undefined && !configStore.existsOnDisk()) {
      configStore.config.bank.autoCheck = pluginAutoCheckBank;
    }
    const stateStore = new StateStore(dataDir);
    let eng = null;
    const det = new LocalFingerprintDetector({
      getConfig: () => configStore.get(),
      dataDir,
      onBankUpdated: () => eng?.emitUpdate("bank_updated"),
    });
    const magpieClient = new MagpieClient({
      getConfig: () => configStore.get(),
    });
    eng = new GuardEngine({
      configStore,
      stateStore,
      fpClient: det,
      magpieClient,
    });

    try {
      const started = await startGuardServer({
        port,
        configStore,
        stateStore,
        fpClient: det,
        magpieClient,
        engine: eng,
      });
      if (closed) {
        eng.stop();
        await det.close();
        await started.close();
        return;
      }
      srv = started;
      engine = eng;
      detector = det;
      started.server.once("close", () => {
        if (!closed && srv === started) {
          srv = null;
          scheduleRecovery(true);
        }
      });
      engine.start();
    } catch (err) {
      eng.stop();
      await det.close().catch(() => {});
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

  let recoveryTimer = null;
  let recoveryAttempt = 0;
  const scheduleRecovery = (resetBackoff = false) => {
    if (closed || srv) return;
    if (resetBackoff) recoveryAttempt = 0;
    if (recoveryTimer) clearTimeout(recoveryTimer);
    const delays = [1000, 2000, 4000, 8000, 10000];
    const delayMs = delays[Math.min(recoveryAttempt, delays.length - 1)];
    recoveryAttempt++;
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      triggerEnsure()
        .then(() => {
          lastErrMsg = "";
          if (srv) recoveryAttempt = 0;
        })
        .catch((err) => {
          const msg = err?.message || String(err);
          if (msg !== lastErrMsg) {
            console.warn(`[fingerprint-guard] Service recovery: ${msg}`);
            lastErrMsg = msg;
          }
        })
        .finally(() => {
          scheduleRecovery(false);
        });
    }, delayMs);
    if (typeof recoveryTimer.unref === "function") recoveryTimer.unref();
  };

  await triggerEnsure();
  if (!srv) scheduleRecovery();

  let closePromise = null;

  const handle = {
    get port() {
      return srv?.port ?? port;
    },
    get role() {
      return srv ? "owner" : "attached";
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        if (recoveryTimer) {
          clearTimeout(recoveryTimer);
          recoveryTimer = null;
        }
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        await booting?.catch(() => {});
        engine?.stop();
        await detector?.close();
        await srv?.close();
        engine = null;
        detector = null;
        srv = null;
      })();
      return closePromise;
    },
  };

  const onSignal = () => {
    handle.close().catch(() => {});
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  return handle;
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
