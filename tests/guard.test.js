import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ConfigStore, MASKED_PLACEHOLDER, getFuseRecoveryMode, sanitizeConfigForUI, validateConfigPatch } from "../src/config.js";
import { GuardEngine, computeNextPatrolTimeMs, evaluateFingerprintJob, isAuthCredentialError, isWithinScheduleWindow } from "../src/engine.js";
import { parseCustomHeaders, resolveRequestHeaders } from "../src/headers.js";
import {
  LocalFingerprintDetector,
  SDK_VERSION,
  checkProvenanceMismatch,
  chooseApi,
  discoverGatewayUrl,
  encodeAccountHeader,
  filterCatalogModels,
  isNonRetryableSampleError,
  readBankManifest,
  verifyBankFileChecksum,
} from "../src/local-detector.js";
import { MagpieClient, isMagpieQuotaCapError, isQuotaExhausted } from "../src/magpie-client.js";
import { buildNotificationContent, dispatchNotifications, fmtBeijingTime, signDingTalk, signFeishu, signWebhookBody } from "../src/notifier.js";
import { startGuardService } from "../src/plugin.js";
import { startGuardServer } from "../src/server.js";
import { analyzeUsageTail, scanUsageSpeedAsync } from "../src/speed-watch.js";
import { StateStore, isValidJobId } from "../src/storage.js";

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-guard-test-"));
}

function makeJob({
  id = "job-1",
  state = "completed",
  targetState = "completed",
  decision = "scored",
  prediction = "gpt-6.3-astra",
  predictionName,
  probability = 0.95,
}) {
  return {
    id,
    createdAt: new Date().toISOString(),
    state,
    results: [{
      id: "t1",
      state: targetState,
      samples: [{ state: "complete", response_model: "codex/gpt-6.3-astra" }],
      provenance: [{ mismatch: false }],
      analysis:
        decision === null
          ? null
          : {
              decision,
              prediction,
              prediction_name: predictionName || prediction,
              results: [{ model: prediction, display_name: predictionName || prediction, probability, score: 3.5 }],
            },
    }],
  };
}

describe("evaluateFingerprintJob", () => {
  test("matches exact model, merged display_name alias, and allowedPredictions whitelist", () => {
    expect(evaluateFingerprintJob(makeJob({ prediction: "gpt-6.3-astra", probability: 0.92 }), "codex/gpt-6.3-astra").verdict).toBe("ok");
    expect(
      evaluateFingerprintJob(
        makeJob({ prediction: "gpt-6-astra", predictionName: "gpt-6-astra/6.1-sol", probability: 0.91 }),
        "codex/gpt-6.1-sol",
      ).verdict,
    ).toBe("ok");
    expect(
      evaluateFingerprintJob(makeJob({ prediction: "gpt-6.3-astra-preview", probability: 0.95 }), "codex/gpt-6.3-astra", {
        allowedPredictions: ["gpt-6.3-astra-preview"],
      }).verdict,
    ).toBe("ok");
  });

  test("applies default 85% threshold and respects custom threshold", () => {
    const dir = makeTmpDir();
    try {
      expect(new ConfigStore(dir).get().detection.confidenceThreshold).toBe(85);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(evaluateFingerprintJob(makeJob({ prediction: "gpt-5.6-luna", probability: 0.84 }), "codex/gpt-6.3-astra").verdict).toBe("uncertain");
    expect(evaluateFingerprintJob(makeJob({ prediction: "gpt-5.6-luna", probability: 0.86 }), "codex/gpt-6.3-astra").verdict).toBe("degraded");
    expect(
      evaluateFingerprintJob(makeJob({ prediction: "gpt-5.6-luna", probability: 0.72 }), "codex/gpt-6.3-astra", {
        confidenceThreshold: 70,
      }).verdict,
    ).toBe("degraded");
  });

  test("surfaces sample error details and partial prediction hints on incomplete jobs", () => {
    const partialJob = {
      id: "job-part",
      state: "failed",
      results: [{
        id: "t1",
        state: "failed",
        samples: [
          { state: "complete", count: 300, expected_count: 300, error: null },
          { state: "complete", count: 298, expected_count: 298, error: null },
          { state: "failed", count: 0, expected_count: 304, error: "Upstream error: Our servers are currently overloaded." },
        ],
        provenance: [{ mismatch: false }],
        analysis: { decision: "partial", prediction: "gpt-5.6-luna", prediction_name: "gpt-5.6-luna", results: [] },
      }],
    };
    const ev = evaluateFingerprintJob(partialJob, "codex/gpt-6.3-astra");
    expect(ev.verdict).toBe("error");
    expect(ev.reason).toContain("2/3 成功");
    expect(ev.reason).toContain("overloaded");
    expect(ev.reason).toContain("gpt-5.6-luna");
  });
});

describe("GuardEngine two-step confirmation & auto-fuse", () => {
  test("first degraded schedules recheck; second ok clears suspect without fusing", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: true, delayMinutes: 0.1 },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);

    let calls = 0;
    const disabledCalls = [];
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        async runSingleDetection() {
          calls++;
          return calls === 1
            ? makeJob({ id: "j1", prediction: "gpt-5.6-luna", probability: 0.92 })
            : makeJob({ id: "j2", prediction: "gpt-6.3-astra", probability: 0.94 });
        },
      },
      magpieClient: {
        async getSubscriptionProviders() {
          return [{
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            chosenModels: ["gpt-6.3-astra"],
            accounts: [{ user: "a@example.com", enabled: true }, { user: "b@example.com", enabled: true }],
          }];
        },
        async disableAccount(args) {
          disabledCalls.push(args);
        },
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const item = { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "a@example.com", model: "codex/gpt-6.3-astra" };
    const r1 = await engine.executeCheck(item, { phase: "primary", trigger: "manual" });
    expect(r1.status).toBe("suspect");
    expect(disabledCalls.length).toBe(0);
    expect(alerts.length).toBe(0);

    engine.stop();
    const r2 = await engine.executeCheck(item, { phase: "recheck", trigger: "recheck", firstCheck: r1.evaluation });
    expect(r2.status).toBe("ok");
    expect(disabledCalls.length).toBe(0);
    expect(stateStore.state.accountStates["codex::a@example.com::codex/gpt-6.3-astra"].status).toBe("healthy");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("confirmed degraded fuses account when enough healthy accounts remain, and protects last active account", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: false },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);

    let accounts = [
      { user: "bad@example.com", enabled: true },
      { user: "good@example.com", enabled: true },
    ];
    const disabledCalls = [];
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: { runSingleDetection: async () => makeJob({ id: "j-bad", prediction: "gpt-5.6-luna", probability: 0.99 }) },
      magpieClient: {
        getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", chosenModels: ["gpt-6.3-astra"], accounts }],
        disableAccount: async (args) => {
          disabledCalls.push(args);
          accounts = accounts.map((a) => (a.user === args.user ? { ...a, enabled: false } : a));
        },
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const r1 = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "bad@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "recheck", trigger: "recheck", firstCheck: { prediction: "gpt-5.6-luna", probability: 0.98, at: new Date().toISOString() } },
    );
    expect(r1.fuseResult.action).toBe("fused");
    expect(disabledCalls).toEqual([{ agent: "codex", user: "bad@example.com", hours: 0 }]);
    expect(stateStore.state.fusedAccounts["codex::bad@example.com"]).toBeTruthy();

    const r2 = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "good@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "primary", trigger: "schedule" },
    );
    expect(r2.fuseResult.action).toBe("protected_last_account");
    expect(disabledCalls.length).toBe(1);
    expect(alerts[1].fuseSummary).toContain("保底保护");
    expect(alerts[1].proxyRiskHint).toContain("代理");
    expect(stateStore.state.proxyRiskAlerts.codex.count).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("skips patrol gracefully without fusing or spamming logs when gateway is unreachable", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: true },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        checkHealth: async () => ({ ok: false, error: "Connection refused" }),
        runSingleDetection: async () => {
          throw new Error("should not be called");
        },
      },
      magpieClient: { getSubscriptionProviders: async () => [] },
    });

    const s1 = await engine.runPatrol({ trigger: "schedule" });
    const s2 = await engine.runPatrol({ trigger: "schedule" });
    expect(s1.skipped).toBe("gateway_unavailable");
    expect(s2.skipped).toBe("gateway_unavailable");
    expect(stateStore.state.events.filter((e) => e.type === "patrol_skipped_gateway").length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("cooldown recheck recovers and auto-restores, and clears stale error status when still degraded", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
      detection: { retryOnError: 1, sampleParallel: 1 },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    stateStore.state.accountStates["codex::cooled@example.com::codex/gpt-6.3-astra"] = {
      provider: "codex",
      account: "cooled@example.com",
      model: "codex/gpt-6.3-astra",
      status: "error",
    };
    stateStore.state.fusedAccounts["codex::cooled@example.com"] = {
      provider: "codex",
      providerName: "ChatGPT",
      agent: "codex",
      account: "cooled@example.com",
      model: "codex/gpt-6.3-astra",
      fusedAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      restoredAt: null,
    };
    stateStore.save();

    let mode = "fail_then_degraded";
    let attempts = 0;
    const enabledCalls = [];
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        checkHealth: async () => ({ ok: true }),
        runSingleDetection: async () => {
          attempts++;
          if (mode === "fail_then_degraded") {
            return attempts === 1
              ? makeJob({ id: "j-fail", state: "failed", targetState: "failed" })
              : makeJob({ id: "j-deg", prediction: "gpt-5.6-luna", probability: 0.99 });
          }
          return makeJob({ id: "j-rec", prediction: "gpt-6.3-astra", probability: 0.96 });
        },
      },
      magpieClient: {
        getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "cooled@example.com", enabled: false }] }],
        enableAccount: async (args) => enabledCalls.push(args),
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const evalRes = await engine.detectAndEvaluateWithRetry(
      { rule: configStore.get().targets[0], provider: "codex", account: "cooled@example.com", model: "codex/gpt-6.3-astra" },
      { retryDelayMs: 1 },
    );
    expect(attempts).toBe(2);
    expect(evalRes.verdict).toBe("degraded");

    await engine.executeCooldownCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "cooled@example.com", model: "codex/gpt-6.3-astra" },
      "codex::cooled@example.com",
    );
    expect(stateStore.state.accountStates["codex::cooled@example.com::codex/gpt-6.3-astra"].status).toBe("degraded");

    mode = "ok";
    const out = await engine.runDueCooldownRechecks({ force: true });
    expect(out[0].status).toBe("recovered");
    expect(out[0].restored).toBe(true);
    expect(enabledCalls).toEqual([{ agent: "codex", user: "cooled@example.com" }]);
    expect(alerts[0].title).toContain("恢复");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("manual check on already-paused account stays silent when degraded and marks recovered_ready when healthy", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: true, delayMinutes: 3 },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      detection: { retryOnError: 0 },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    stateStore.state.fusedAccounts["codex::paused@example.com"] = {
      provider: "codex",
      providerName: "ChatGPT",
      agent: "codex",
      account: "paused@example.com",
      model: "codex/gpt-6.3-astra",
      fusedAt: new Date(Date.now() - 5 * 3600 * 1000).toISOString(),
      restoredAt: null,
    };
    stateStore.save();

    let mode = "degraded";
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        checkHealth: async () => ({ ok: true }),
        runSingleDetection: async () =>
          mode === "degraded"
            ? makeJob({ id: "j-bad", prediction: "gpt-5.6-luna", probability: 0.99 })
            : makeJob({ id: "j-ok", prediction: "gpt-6.3-astra", probability: 0.97 }),
      },
      magpieClient: {
        getSubscriptionProviders: async () => [{
          id: "codex",
          name: "ChatGPT",
          agent: "codex",
          accounts: [{ user: "paused@example.com", enabled: false }, { user: "ok@example.com", enabled: true }],
        }],
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const r1 = await engine.runSingleCheckNow({ provider: "codex", account: "paused@example.com", model: "codex/gpt-6.3-astra" });
    expect(r1.fuseResult.action).toBe("already_disabled");
    expect(engine.pendingRechecks.size).toBe(0);
    expect(alerts.length).toBe(0);

    const patrolItems = await engine.resolvePatrolItems(configStore.get());
    expect(patrolItems.map((i) => i.account)).toEqual(["ok@example.com"]);

    // Verify accountOrder and maskAccounts persist across partial config saves
    configStore.save({ accountOrder: ["codex::b@example.com", "codex::a@example.com"], maskAccounts: true });
    configStore.save({ detection: { confidenceThreshold: 85 } });
    expect(configStore.get().accountOrder).toEqual(["codex::b@example.com", "codex::a@example.com"]);
    expect(configStore.get().maskAccounts).toBe(true);
    const multiEngine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {},
      magpieClient: {
        getSubscriptionProviders: async () => [{
          id: "codex",
          name: "ChatGPT",
          agent: "codex",
          accounts: [
            { user: "a@example.com", enabled: true },
            { user: "c@example.com", enabled: true },
            { user: "b@example.com", enabled: true },
          ],
        }],
      },
    });
    const orderedItems = await multiEngine.resolvePatrolItems(configStore.get());
    expect(orderedItems.map((i) => i.account)).toEqual(["b@example.com", "a@example.com", "c@example.com"]);

    mode = "ok";
    const r2 = await engine.runSingleCheckNow({ provider: "codex", account: "paused@example.com", model: "codex/gpt-6.3-astra" });
    expect(r2.status).toBe("ok");
    expect(stateStore.state.accountStates["codex::paused@example.com::codex/gpt-6.3-astra"].status).toBe("recovered_ready");
    expect(stateStore.state.fusedAccounts["codex::paused@example.com"].recoveredReady).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("sends concise daily digest once per Beijing day", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({ schedule: { enabled: false }, digest: { enabled: true, hour: 9 } });
    const stateStore = new StateStore(dir);
    stateStore.addEvent({ type: "check_ok", level: "success", title: "ok" });
    stateStore.addEvent({ type: "account_fused", level: "critical", title: "fused" });

    const sent = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {},
      magpieClient: {
        getSubscriptionProviders: async () => [{
          id: "codex",
          name: "ChatGPT",
          agent: "codex",
          accounts: [
            { user: "a@example.com", enabled: true, quotas: [{ name: "7 days", used: 62, remaining: 38 }] },
            { user: "paused@example.com", enabled: false, quotas: [{ name: "7 days", used: 90, remaining: 10 }] },
          ],
        }],
      },
      notifyFn: async (_cfg, ev) => {
        sent.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const bj10am = new Date("2026-12-26T02:00:00.000Z");
    await engine.sendDailyDigest({ trigger: "manual", now: bj10am });
    expect(stateStore.state.lastDigestDate).toBeNull();
    expect(await engine.maybeSendDailyDigest(bj10am)).toBe(true);
    expect(await engine.maybeSendDailyDigest(bj10am)).toBe(false);
    expect(sent.length).toBe(2);
    expect(sent[1].customLines.join("\n")).toContain("剩 38%");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("runProbeOnly returns rich Top-3 & sample details without fusing, alerting, or mutating account state", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: true, delayMinutes: 3 },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
    });
    const stateStore = new StateStore(dir);

    let fuseCalls = 0;
    let notifyCalls = 0;
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        checkHealth: async () => ({ ok: true }),
        runSingleDetection: async () => ({
          id: "probe-job-1",
          state: "completed",
          bank: { builtAt: "2026-12-22T07:32:45.044Z", sdk: SDK_VERSION },
          results: [{
            id: "t1",
            api: "responses",
            state: "completed",
            samples: [
              { state: "complete", count: 310, expected_count: 310, first_byte_ms: 2100, response_model: "codex/gpt-6.3-astra", error: null },
              { state: "complete", count: 300, expected_count: 300, first_byte_ms: 1950, response_model: "codex/gpt-6.3-astra", error: null },
              { state: "complete", count: 320, expected_count: 320, first_byte_ms: 2250, response_model: "codex/gpt-6.3-astra", error: null },
            ],
            provenance: [{ mismatch: false }],
            analysis: {
              decision: "scored",
              prediction: "gpt-5.6-luna",
              prediction_name: "gpt-5.6-luna",
              results: [
                { model: "gpt-5.6-luna", display_name: "gpt-5.6-luna", probability: 0.998, score: 4.1 },
                { model: "gpt-6.3-astra", display_name: "gpt-6.3-astra", probability: 0.002, score: 1.2 },
              ],
            },
          }],
        }),
      },
      magpieClient: {
        disableAccount: async () => {
          fuseCalls++;
        },
        enableAccount: async () => {
          fuseCalls++;
        },
      },
      notifyFn: async () => {
        notifyCalls++;
        return [];
      },
    });

    const probe = await engine.runProbeOnly({ model: "codex/gpt-6.3-astra", account: "active@example.com" });
    expect(probe.verdict).toBe("degraded");
    expect(probe.prediction).toBe("gpt-5.6-luna");
    expect(probe.topCandidates.length).toBe(2);
    expect(probe.samples.length).toBe(3);
    expect(fuseCalls).toBe(0);
    expect(notifyCalls).toBe(0);
    expect(engine.pendingRechecks.size).toBe(0);
    expect(Object.keys(stateStore.state.accountStates).length).toBe(0);
    expect(Object.keys(stateStore.state.fusedAccounts).length).toBe(0);
    expect(stateStore.state.events.length).toBe(0);
    expect(engine.getRuntimeSnapshot().lastProbe.id).toBe("probe-job-1");
    expect(engine.getRuntimeSnapshot().probeHistory.length).toBe(1);
    expect(new StateStore(dir).state.probeHistory[0].id).toBe("probe-job-1");
    expect(engine.getRuntimeSnapshot().lastCompletion.type).toBe("probe_only");
    expect(engine.getRuntimeSnapshot().lastCompletion.level).toBe("warning");
    expect(engine.getRuntimeSnapshot().lastCompletion.message).toContain("gpt-5.6-luna");

    engine.clearLastProbe();
    expect(engine.getRuntimeSnapshot().lastProbe).toBeNull();
    expect(engine.getRuntimeSnapshot().probeHistory.length).toBe(0);
    expect(new StateStore(dir).state.probeHistory.length).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("SpeedWatch zero-cost anomaly detection", () => {
  test("detects tok/s speed spike and served model mismatch while ignoring provider prefix differences", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    const lines = [];
    for (let i = 0; i < 10; i++) {
      lines.push(JSON.stringify({ t: new Date(now - 3 * 3600 * 1000 + i * 1000).toISOString(), provider: "codex", providerAccount: "spike@example.com", req: "gpt-6.3-astra", served: "gpt-6.3-astra", out: 220, flow_ms: 4000, status: 200 }));
      lines.push(JSON.stringify({ t: new Date(now - 10 * 60 * 1000 + i * 1000).toISOString(), provider: "codex", providerAccount: "spike@example.com", req: "gpt-6.3-astra", served: "gpt-6.3-astra", out: 320, flow_ms: 4000, status: 200 }));
    }
    for (let i = 0; i < 2; i++) {
      lines.push(JSON.stringify({ t: new Date(now - 5 * 60 * 1000 + i * 1000).toISOString(), provider: "codex", providerAccount: "moved@example.com", req: "gpt-6.3-astra", served: "gpt-5.6-luna", out: 100, flow_ms: 2000, status: 200 }));
    }
    for (let i = 0; i < 4; i++) {
      lines.push(JSON.stringify({ t: new Date(now - 3 * 60 * 1000 + i * 1000).toISOString(), provider: "codex", providerAccount: "normal@example.com", req: "codex/gpt-6.3-astra", served: "gpt-6.3-astra", out: 220, flow_ms: 4000, status: 200 }));
    }

    const { metrics, anomalies } = analyzeUsageTail(lines, { nowMs: now, spikePercent: 25, minRecentSamples: 8 });
    expect(anomalies.length).toBe(2);
    expect(anomalies.find((a) => a.account === "spike@example.com")?.anomaly).toBe("speed_spike");
    expect(anomalies.find((a) => a.account === "moved@example.com")?.anomaly).toBe("model_moved");
    expect(metrics["codex::normal@example.com::gpt-6.3-astra"]?.recentMoved).toBe(0);
  });
});

describe("LocalFingerprintDetector standalone engine", () => {
  test("filters routing groups & non-text models, chooses protocol, and encodes account headers", () => {
    const models = filterCatalogModels([
      { id: "codex/gpt-6.3-astra", display_name: "GPT 6.3 Astra", native_endpoints: ["/v1/responses"] },
      { id: "google-vertex/gemini-4-neon", display_name: "Gemini 4 Neon" },
      { id: "claude/claude-opus-5.6", native_endpoints: ["/v1/messages"] },
      { id: "group/default", magpie_cards: [{ id: "a" }] },
      { id: "auto/smart", magpie_by: "routing group", owned_by: "system" },
      { id: "codex/gpt-image-2", kind: "image" },
      { id: "openai/text-embedding-3-large", type: "embedding" },
      { id: "bare-model-without-provider" },
    ]);
    expect(models.map((m) => m.id)).toEqual(["codex/gpt-6.3-astra", "google-vertex/gemini-4-neon", "claude/claude-opus-5.6"]);
    expect(chooseApi("auto", models[0])).toBe("responses");
    expect(chooseApi("auto", models[1])).toBe("chat_completions");
    expect(chooseApi("auto", models[2])).toBe("messages");
    expect(chooseApi("anthropic", models[0])).toBe("messages");
    expect(encodeAccountHeader("demo@example.com")).toBe("demo@example.com");
    expect(encodeAccountHeader("测试账号")).toBe(encodeURIComponent("测试账号"));
    expect(discoverGatewayUrl("[::]:20801")).toBe("http://127.0.0.1:20801");
    expect(discoverGatewayUrl("0.0.0.0:3425")).toBe("http://127.0.0.1:3425");
  });

  test("reads bank manifest header and verifies sha256 payload checksum", async () => {
    const dir = makeTmpDir();
    const binPath = path.join(dir, "reference.bin");
    const payload = Buffer.from("mock-detector-binary-payload-v2");
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const bundle = Buffer.from(
      JSON.stringify({
        schema: "lmfpd-data-v1",
        detector_schema: "shared-detector-v2",
        built_at: "2026-12-22T07:32:45.044Z",
        models: [{ id: "gpt-6.3-astra" }, { id: "gpt-5.6-luna" }],
        files: { "shared_detector.bin": { sha256: sha } },
      }),
      "utf8",
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(bundle.length, 0);
    fs.writeFileSync(binPath, Buffer.concat([lenBuf, bundle, payload]));

    const m = await readBankManifest(binPath);
    expect(m.modelCount).toBe(2);
    expect(m.version).toBe(sha);
    expect((await verifyBankFileChecksum(binPath, sha)).version).toBe(sha);
    await expect(verifyBankFileChecksum(binPath, "0".repeat(64))).rejects.toThrow("checksum mismatch");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("routes per-account probes through scoped loopback proxy and retries only the failed sample", async () => {
    const dir = makeTmpDir();
    const capturedHeaders = [];

    const mockGateway = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "codex/gpt-6.3-astra", display_name: "GPT 6.3 Astra", native_endpoints: ["/v1/responses"] }] }));
        return;
      }
      if (req.url?.startsWith("/v1/magpie/route")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ route: { model: "codex/gpt-6.3-astra" } }));
        return;
      }
      if (req.url === "/v1/responses") {
        capturedHeaders.push({ account: req.headers["x-magpie-account"], session: req.headers["x-magpie-session"] });
        res.writeHead(200, { "Content-Type": "text/event-stream", "X-Magpie-Provider": "codex", "X-Magpie-Model": "codex/gpt-6.3-astra" });
        res.end("data: {}\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = mockGateway.address().port;

    let sampleCalls = 0;
    const detector = new LocalFingerprintDetector({
      getConfig: () => ({ connection: { gatewayUrl: `http://127.0.0.1:${gwPort}`, gatewayApiKey: "", bankSource: "" }, bank: { autoCheck: false } }),
      dataDir: dir,
      generateChallengesImpl: () => [
        { id: "c1", expected_count: 300, prompt: "p1" },
        { id: "c2", expected_count: 305, prompt: "p2" },
        { id: "c3", expected_count: 310, prompt: "p3" },
      ],
      requestSampleImpl: async (cfg, ch) => {
        sampleCalls++;
        const res = await fetch(`${cfg.baseUrl}/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: cfg.model }),
        });
        await res.text();
        if (ch.id === "c2" && sampleCalls === 2) {
          return { state: "failed", text: "", raw_text: "", count: 0, expected_count: ch.expected_count, error: "502 EOF" };
        }
        return {
          state: "complete",
          text: "1,2,3",
          raw_text: "1,2,3",
          count: ch.expected_count,
          expected_count: ch.expected_count,
          first_byte_ms: 420,
          response_model: cfg.model,
          response_id: `resp-${sampleCalls}`,
          error: null,
        };
      },
    });
    detector.detector = {
      builtAt: "2026-12-22T07:32:45.044Z",
      analyze: (outputs) => ({
        decision: "scored",
        prediction: "gpt-6.3-astra",
        prediction_name: "gpt-6.3-astra",
        results: [{ model: "gpt-6.3-astra", display_name: "gpt-6.3-astra", probability: 0.96, score: 3.7 }],
        used_outputs: outputs.length,
      }),
    };
    detector.bankMeta = { builtAt: "2026-12-22T07:32:45.044Z", checkedAtMs: Date.now(), modelCount: 89, version: "a".repeat(64) };
    detector.bankStatus.ready = true;
    detector.bankStatus.builtAt = "2026-12-22T07:32:45.044Z";

    try {
      const job = await detector.runSingleDetection(
        { model: "codex/gpt-6.3-astra", account: "demo@example.com", sampleParallel: 1, retryOnError: 1 },
        { sampleRetryDelayMs: 5 },
      );
      expect(job.state).toBe("completed");
      expect(job.bank.sdk).toBe(SDK_VERSION);
      expect(sampleCalls).toBe(4);
      expect(capturedHeaders.every((h) => h.account === "demo@example.com")).toBe(true);
      expect(capturedHeaders.every((h) => String(h.session || "").startsWith("fp-guard-"))).toBe(true);
      expect(evaluateFingerprintJob(job, "codex/gpt-6.3-astra").verdict).toBe("ok");
    } finally {
      await detector.close();
      await new Promise((r) => mockGateway.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refreshes checkedAtMs when bank is up to date and busts caches when gateway changes", async () => {
    const dir = makeTmpDir();
    const binPath = path.join(dir, "reference.bin");
    const payload = Buffer.from("mock-payload-for-cache-test");
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const bundleObj = {
      schema: "lmfpd-data-v1",
      detector_schema: "shared-detector-v2",
      built_at: "2026-12-22T07:32:45.044Z",
      models: [{ id: "gpt-6.3-astra" }],
      files: { "shared_detector.bin": { sha256: sha } },
    };
    const bundle = Buffer.from(JSON.stringify(bundleObj), "utf8");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(bundle.length, 0);
    fs.writeFileSync(binPath, Buffer.concat([lenBuf, bundle, payload]));
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(binPath, oldTime, oldTime);

    let gwUrl = "http://127.0.0.1:20801";
    let probeCalls = 0;
    let modelCalls = 0;
    const det = new LocalFingerprintDetector({
      getConfig: () => ({ connection: { gatewayUrl: gwUrl, gatewayApiKey: "", bankSource: "https://mock.bank/" }, bank: { autoCheck: true } }),
      dataDir: dir,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/bundle.json")) {
          probeCalls++;
          return new Response(JSON.stringify(bundleObj), { status: 200 });
        }
        if (u.endsWith("/v1/models")) {
          modelCalls++;
          return new Response(JSON.stringify({ data: [{ id: "codex/gpt-6.3-astra" }] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });
    det.detector = { builtAt: bundleObj.built_at, analyze: () => ({ decision: "scored", results: [] }) };
    det.lastBankSourceKey = det.getBankSourceKey();

    try {
      expect((await det.checkBankUpdate({ apply: true })).upToDate).toBe(true);
      expect(probeCalls).toBe(1);
      expect(Date.now() - det.bankMeta.checkedAtMs).toBeLessThan(5000);
      await det.ensureDetector();
      expect(probeCalls).toBe(1);

      await det.getModelsAndAccounts();
      await det.getModelsAndAccounts();
      expect(modelCalls).toBe(1);
      gwUrl = "http://127.0.0.1:20899";
      await det.getModelsAndAccounts();
      expect(modelCalls).toBe(2);

      det.invalidateCaches({ clearDetector: true });
      expect(det.detector).toBeNull();

      const oldTmp = path.join(dir, "reference.bin.seed-999.tmp");
      const freshTmp = path.join(dir, "state.json.1.tmp");
      fs.writeFileSync(oldTmp, "stale");
      fs.writeFileSync(freshTmp, "fresh");
      fs.utimesSync(oldTmp, oldTime, oldTime);
      await det.cleanupStaleTempFiles();
      expect(fs.existsSync(oldTmp)).toBe(false);
      expect(fs.existsSync(freshTmp)).toBe(true);
      expect(fs.existsSync(binPath)).toBe(true);
    } finally {
      await det.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Notifier signing & dispatch", () => {
  test("computes signatures, formats 4-line Asia/Shanghai alert, and dispatches all 7 channels", async () => {
    expect(signDingTalk("SECtest", 1700000000000).sign.length).toBeGreaterThan(10);
    expect(signFeishu("feishu-sec", "1700000000").sign.length).toBeGreaterThan(10);
    expect(signWebhookBody("wh-sec", '{"a":1}').startsWith("sha256=")).toBe(true);

    const content = buildNotificationContent({
      type: "confirmed_degraded",
      level: "critical",
      at: "2026-12-25T14:06:17.000Z",
      provider: "codex",
      providerName: "ChatGPT",
      account: "demo-account@example.com",
      model: "codex/gpt-6.3-astra",
      prediction: "gpt-5.6-luna",
      probability: 0.9993,
      firstCheck: { prediction: "gpt-5.6-luna", probability: 1.0 },
      secondCheck: { prediction: "gpt-5.6-luna", probability: 0.9993 },
      shortAction: "已停用 · 剩 1 个可用",
      title: "🚨 账号降智已熔断",
    });
    expect(content.lines.length).toBe(5);
    expect(content.markdown).toContain("gpt-6.3-astra → **gpt-5.6-luna**");
    expect(content.markdown).toContain("100% / 99.9%");
    expect(content.markdown).toContain("12-25 22:06");

    const sent = [];
    const mockFetch = async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      const payload = String(url).includes("day.app") ? { code: 200, message: "success" } : { errcode: 0, code: 0, ok: true };
      return new Response(JSON.stringify(payload), { status: 200 });
    };

    const results = await dispatchNotifications(
      {
        dingtalk: { enabled: true, webhook: "https://oapi.dingtalk.com/robot/send?access_token=abc", secret: "SEC123", atAll: false, atMobiles: "13800000000" },
        wecom: { enabled: true, webhook: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz" },
        feishu: { enabled: true, webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/123", secret: "fssec" },
        telegram: { enabled: true, botToken: "123:ABC", chatId: "-100999" },
        discord: { enabled: true, webhook: "https://discord.com/api/webhooks/1/2" },
        bark: { enabled: true, server: "https://api.day.app", deviceKey: "bark-key", group: "Guard" },
        webhook: { enabled: true, url: "https://example.com/hook", secret: "whsec", headersJson: '{"X-Custom":"1"}' },
      },
      { type: "test", at: new Date().toISOString() },
      mockFetch,
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(sent.length).toBe(7);
    expect(sent[0].url).toContain("sign=");
    expect(sent[2].body.sign).toBeTruthy();
    expect(sent[6].headers["X-Guard-Signature-256"]).toContain("sha256=");
  });
});

describe("Schedule window, HTTP server, and persistence", () => {
  test("schedule window respects work hours and weekdays", () => {
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date("2026-12-23T10:00:00"))).toBe(true);
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date("2026-12-23T23:00:00"))).toBe(false);
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date("2026-12-27T10:00:00"))).toBe(false);
  });

  test("server enforces auth, preserves masked secrets, validates channels, and invalidates caches", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      notifications: { dingtalk: { enabled: true, webhook: "https://dt.example/real", secret: "SECreal" } },
    });
    const stateStore = new StateStore(dir);
    let invalidated = 0;
    const fpClient = {
      checkHealth: async () => ({ ok: true, mode: "builtin", version: SDK_VERSION, sdkVersion: SDK_VERSION, bank: { ready: true, modelCount: 89 } }),
      getModelsAndAccounts: async () => ({ models: [] }),
      invalidateCaches: () => {
        invalidated++;
      },
      checkBankUpdate: async () => ({ ok: true, updated: true, modelCount: 90, builtAt: "2026-12-27T00:00:00.000Z", source: "https://lm.ikale.io/data/" }),
      getBankStatus: () => ({ ready: true, modelCount: 90, sdkVersion: SDK_VERSION }),
    };
    const magpieClient = { checkHealth: async () => ({ ok: true, providerCount: 2 }), getSubscriptionProviders: async () => [] };
    const engine = new GuardEngine({ configStore, stateStore, fpClient, magpieClient });
    const srv = await startGuardServer({ port: 0, configStore, stateStore, fpClient, magpieClient, engine });

    try {
      expect((await fetch(`http://127.0.0.1:${srv.port}/_guard/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${srv.port}/api/config`)).status).toBe(401);

      const authHeaders = { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" };
      const boot = await (await fetch(`http://127.0.0.1:${srv.port}/api/bootstrap`, { headers: authHeaders })).json();
      expect(boot.health.detector.mode).toBe("builtin");
      expect(boot.config.notifications.dingtalk.webhook).toBe(MASKED_PLACEHOLDER);

      const putRes = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          detection: { confidenceThreshold: 90 },
          connection: { gatewayUrl: "http://127.0.0.1:20899" },
          notifications: { dingtalk: { enabled: true, webhook: MASKED_PLACEHOLDER, secret: MASKED_PLACEHOLDER } },
        }),
      });
      expect(putRes.status).toBe(200);
      expect(configStore.get().detection.confidenceThreshold).toBe(90);
      expect(configStore.get().notifications.dingtalk.webhook).toBe("https://dt.example/real");
      expect(sanitizeConfigForUI(configStore.get()).notifications.dingtalk._configured).toBe(true);
      expect(invalidated).toBe(1);

      const badChan = await fetch(`http://127.0.0.1:${srv.port}/api/notify/test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ channel: "__proto__" }),
      });
      expect(badChan.status).toBe(400);

      const noRulesPatrol = await fetch(`http://127.0.0.1:${srv.port}/api/patrol/run`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(noRulesPatrol.status).toBe(400);
      expect((await noRulesPatrol.json()).error).toContain("监控模型");

      const bankRes = await fetch(`http://127.0.0.1:${srv.port}/api/bank/check`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apply: true }),
      });
      expect((await bankRes.json()).modelCount).toBe(90);

      const html = await (await fetch(`http://127.0.0.1:${srv.port}/?theme=%3C/script%3E%3Cscript%3Ealert(1)%3C/script%3E&lang=en&provider=codex&wall=1`)).text();
      expect(html).not.toContain("alert(1)");
      expect(html).not.toContain("__GUARD_VERSION__");
      expect(html).toContain('"lang":"en"');
      expect(html).toContain('"provider":"codex"');
      expect(html).toContain('"wall":true');
      const badProvHtml = await (await fetch(`http://127.0.0.1:${srv.port}/?provider=../bad`)).text();
      expect(badProvHtml).toContain('"provider":""');
      expect((await fetch(`http://127.0.0.1:${srv.port}/i18n.js`)).status).toBe(200);
    } finally {
      engine.stop();
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists pending rechecks across restarts and caches Magpie quotas", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({ schedule: { enabled: false }, recheck: { enabled: true, delayMinutes: 3 } });
    const stateStore1 = new StateStore(dir);

    const eng1 = new GuardEngine({ configStore, stateStore: stateStore1, fpClient: {}, magpieClient: {} });
    eng1.scheduleRecheck(
      { provider: "codex", providerName: "ChatGPT", agent: "codex", account: "recheck@example.com", model: "codex/gpt-6.3-astra" },
      { prediction: "gpt-5.6-luna", probability: 0.99 },
    );
    stateStore1.state.pendingRechecks["codex::stale@example.com::codex/gpt-6.3-astra"] = {
      dueAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
      provider: "codex",
      account: "stale@example.com",
      model: "codex/gpt-6.3-astra",
    };
    stateStore1.save();
    eng1.stop();

    const stateStore2 = new StateStore(dir);
    const eng2 = new GuardEngine({ configStore, stateStore: stateStore2, fpClient: {}, magpieClient: { getSubscriptionProviders: async () => [], enableAccount: async () => {} } });
    eng2.restorePendingRechecks();
    expect(eng2.pendingRechecks.size).toBe(1);
    expect(stateStore2.state.pendingRechecks["codex::stale@example.com::codex/gpt-6.3-astra"]).toBeUndefined();
    await eng2.restoreAccount({ provider: "codex", account: "recheck@example.com" });
    expect(eng2.pendingRechecks.size).toBe(0);
    expect(Object.keys(stateStore2.state.pendingRechecks).length).toBe(0);
    eng2.stop();

    let quotaCalls = 0;
    const mc = new MagpieClient({
      getConfig: () => ({ connection: { magpieWebUrl: "http://127.0.0.1:20800", magpieWebKey: "k" } }),
      quotaCacheTtlMs: 15000,
    });
    mc.api = async () => {
      quotaCalls++;
      return [{ provider: "codex", user: "u@example.com", windows: [{ name: "7 days", used: 20 }] }];
    };
    const m1 = await mc.getQuotasMap();
    const m2 = await mc.getQuotasMap();
    expect(quotaCalls).toBe(1);
    expect(m1.get("codex::u@example.com")?.[0]?.remaining).toBe(80);
    expect(m2.get("codex::u@example.com")?.[0]?.remaining).toBe(80);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("stability: persists auth token across restarts, handles corrupt state, and coalesces/retries MagpieClient", async () => {
    const dir = makeTmpDir();
    try {
      // 1. Corrupt state.json falls back cleanly to initial state without crashing
      fs.writeFileSync(path.join(dir, "state.json"), "{ broken-json", "utf8");
      const ss = new StateStore(dir);
      expect(Array.isArray(ss.state.events)).toBe(true);

      // 2. Persistent .auth-token survives server restart so open UI tabs don't 401
      const cs = new ConfigStore(dir);
      const fpClient = { checkHealth: async () => ({ ok: true }), getModelsAndAccounts: async () => ({ models: [] }) };
      const mcStub = { checkHealth: async () => ({ ok: true }), getSubscriptionProviders: async () => [] };
      const eng = new GuardEngine({ configStore: cs, stateStore: ss, fpClient, magpieClient: mcStub });
      const srv1 = await startGuardServer({ port: 0, configStore: cs, stateStore: ss, fpClient, magpieClient: mcStub, engine: eng });
      const health1 = await (await fetch(`http://127.0.0.1:${srv1.port}/_guard/health`)).json();
      expect(health1.pid).toBe(process.pid);
      const token1 = srv1.token;
      await srv1.close();

      const srv2 = await startGuardServer({ port: 0, configStore: cs, stateStore: ss, fpClient, magpieClient: mcStub, engine: eng });
      expect(srv2.token).toBe(token1);
      await srv2.close();
      eng.stop();

      // 3. MagpieClient single-flight authenticate, transient GET retry, and stale quota fallback
      let authCalls = 0;
      let providerAttempts = 0;
      const mockFetch = async (url) => {
        if (String(url).includes("/?k=")) {
          authCalls++;
          await new Promise((r) => setTimeout(r, 20));
          return new Response("", { status: 303, headers: { "set-cookie": "sid=abc; Path=/" } });
        }
        if (String(url).includes("/api/providers")) {
          providerAttempts++;
          if (providerAttempts === 1) throw new Error("transient ECONNRESET");
          return new Response(JSON.stringify({ providers: [] }), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      };
      const mc = new MagpieClient({
        getConfig: () => ({ connection: { magpieWebUrl: "http://127.0.0.1:20800", magpieWebKey: "secret" } }),
        fetchImpl: mockFetch,
        quotaCacheTtlMs: 1,
      });
      await Promise.all([mc.authenticate(), mc.authenticate(), mc.authenticate()]);
      expect(authCalls).toBe(1);
      const res = await mc.api("GET", "/api/providers");
      expect(res.providers).toEqual([]);
      expect(providerAttempts).toBe(2);

      // Stale quota cache retained when refresh fails
      let failQuota = false;
      mc.api = async () => {
        if (failQuota) throw new Error("timeout");
        return [{ provider: "codex", user: "u@example.com", windows: [{ name: "7 days", used: 30 }] }];
      };
      const q1 = await mc.getQuotasMap({ force: true });
      expect(q1.get("codex::u@example.com")?.[0]?.remaining).toBe(70);
      failQuota = true;
      await new Promise((r) => setTimeout(r, 5));
      const q2 = await mc.getQuotasMap({ force: true });
      expect(q2.get("codex::u@example.com")?.[0]?.remaining).toBe(70);

      // 4. Notifier retries transient 503 and validates bad URLs
      let notifyTries = 0;
      const retryFetch = async () => {
        notifyTries++;
        if (notifyTries === 1) return new Response("busy", { status: 503 });
        return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
      };
      const nRes = await dispatchNotifications(
        {
          dingtalk: { enabled: true, webhook: "https://dt.example/send" },
          wecom: { enabled: true, webhook: "not-a-url" },
        },
        { type: "test", at: new Date().toISOString() },
        retryFetch,
      );
      expect(notifyTries).toBe(2);
      expect(nRes.find((r) => r.channel === "dingtalk")?.ok).toBe(true);
      expect(nRes.find((r) => r.channel === "wecom")?.ok).toBe(false);
      expect(nRes.find((r) => r.channel === "wecom")?.error).toContain("格式无效");

      // 5. Timezone-aware schedule window evaluates Asia/Shanghai regardless of host UTC TZ
      // 2026-12-23T01:30:00Z == 2026-12-23 09:30 Asia/Shanghai (Wednesday work hour)
      expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date("2026-12-23T01:30:00Z"))).toBe(true);
      // 2026-12-23T15:30:00Z == 2026-12-23 23:30 Asia/Shanghai (outside work hours)
      expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date("2026-12-23T15:30:00Z"))).toBe(false);

      // 6. MagpieClient.invalidateAuth resets cached auth
      mc.invalidateAuth();
      expect(mc.cookie).toBe("");
      expect(mc.resolvedUrl).toBe("");

      // 7. Detector deadline timeout reports "failed" (not user "cancelled")
      const timeoutDet = new LocalFingerprintDetector({
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:20801" }, bank: { autoCheck: false } }),
        dataDir: dir,
        generateChallengesImpl: () => [{ id: "c1", expected_count: 300, prompt: "p1" }],
        requestSampleImpl: async () => {
          await new Promise((r) => setTimeout(r, 1200));
          return { state: "complete", text: "1", count: 1, expected_count: 300 };
        },
      });
      timeoutDet.detector = { builtAt: "2026-12-22T00:00:00Z", analyze: () => ({ decision: "scored", results: [] }) };
      timeoutDet.bankMeta = { builtAt: "2026-12-22T00:00:00Z", checkedAtMs: Date.now(), modelCount: 89, version: "a".repeat(64) };
      timeoutDet.catalogCache = { at: Date.now(), url: "http://127.0.0.1:20801", apiKey: "", models: [{ id: "codex/gpt-6.3-astra", nativeEndpoints: ["/v1/responses"] }], accounts: [] };
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, ms >= 1000 ? 40 : ms, ...rest);
      try {
        const timedJob = await timeoutDet.runSingleDetection({ model: "codex/gpt-6.3-astra", retryOnError: 0, deadlineSeconds: 30 });
        expect(timedJob.state).toBe("failed");
        expect(timedJob.results[0].error).toContain("时限");
      } finally {
        globalThis.setTimeout = origSetTimeout;
        await timeoutDet.close();
      }

      // 8. Cancelling a check preserves healthy account state, emits no error alert, and skips deleted fused accounts
      const cancelDir = makeTmpDir();
      try {
        const ccs = new ConfigStore(cancelDir);
        ccs.save({
          schedule: { enabled: false },
          notifications: { notifyOnError: true },
          targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
        });
        const cssStore = new StateStore(cancelDir);
        cssStore.state.accountStates["codex::ok@example.com::codex/gpt-6.3-astra"] = {
          provider: "codex",
          account: "ok@example.com",
          model: "codex/gpt-6.3-astra",
          status: "healthy",
          lastPrediction: "gpt-6.3-astra",
          lastProbability: 0.99,
        };
        cssStore.state.fusedAccounts["codex::removed@example.com"] = {
          provider: "codex",
          account: "removed@example.com",
          model: "codex/gpt-6.3-astra",
          fusedAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
          restoredAt: null,
        };
        cssStore.state.lastPatrolAt = "2026-12-26T00:00:00.000Z";
        cssStore.state.lastPatrolSummary = { total: 1, ok: 1, suspect: 0, degraded: 0, error: 0 };
        cssStore.save();

        let errNotifies = 0;
        const cEng = new GuardEngine({
          configStore: ccs,
          stateStore: cssStore,
          fpClient: {
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async (_opts, { signal }) => {
              await new Promise((r) => setTimeout(r, 30));
              if (signal?.aborted) return makeJob({ id: "j-c", state: "cancelled", targetState: "cancelled", decision: null });
              return makeJob({ id: "j-ok" });
            },
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "ok@example.com", enabled: true }] }],
          },
          notifyFn: async () => {
            errNotifies++;
            return [];
          },
        });
        const patrolP = cEng.runPatrol({ trigger: "manual" });
        await new Promise((r) => setTimeout(r, 10));
        expect(cEng.cancelRunning()).toBe(true);
        await patrolP;
        expect(cssStore.state.accountStates["codex::ok@example.com::codex/gpt-6.3-astra"].status).toBe("healthy");
        expect(errNotifies).toBe(0);
        expect(cssStore.state.lastPatrolAt).toBe("2026-12-26T00:00:00.000Z");

        expect(cEng.reconcileFusedAccounts([{ id: "codex", accounts: [{ user: "ok@example.com", enabled: true }] }])).toBe(true);
        expect(Boolean(cssStore.state.fusedAccounts["codex::removed@example.com"].restoredAt)).toBe(true);
        cEng.stop();
      } finally {
        fs.rmSync(cancelDir, { recursive: true, force: true });
      }

      // 9. Quota-exhausted accounts are skipped by patrol & cooldown, and never count as healthy backups for safety floor
      const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
      const pastIso = new Date(Date.now() - 3600 * 1000).toISOString();
      expect(isQuotaExhausted({ quotas: [{ name: "5 hours", remaining: 0, resetsAt: futureIso }] })).toBe(true);
      expect(isQuotaExhausted({ quotas: [{ name: "5 hours", remaining: 0, resetsAt: pastIso }] })).toBe(false);
      expect(isQuotaExhausted({ quotas: [{ name: "5 hours", remaining: 12, resetsAt: futureIso }] })).toBe(false);

      const qDir = makeTmpDir();
      try {
        const qcs = new ConfigStore(qDir);
        qcs.save({
          schedule: { enabled: false },
          recheck: { enabled: false },
          fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
          targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
        });
        const qss = new StateStore(qDir);
        let qDisabled = 0;
        const qEng = new GuardEngine({
          configStore: qcs,
          stateStore: qss,
          fpClient: {
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async () => makeJob({ id: "j-q", prediction: "gpt-5.6-luna", probability: 0.99 }),
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{
              id: "codex",
              name: "ChatGPT",
              agent: "codex",
              accounts: [
                { user: "active@example.com", enabled: true, quotas: [{ name: "5 hours", remaining: 50, resetsAt: futureIso }] },
                { user: "zero@example.com", enabled: true, quotas: [{ name: "5 hours", remaining: 0, resetsAt: futureIso }] },
              ],
            }],
            disableAccount: async () => { qDisabled++; },
          },
          notifyFn: async () => [],
        });
        const items = await qEng.resolvePatrolItems(qcs.get());
        expect(items.map((i) => i.account)).toEqual(["active@example.com"]);
        const fuseCheck = await qEng.executeCheck(items[0], { phase: "primary", trigger: "manual" });
        expect(fuseCheck.fuseResult.action).toBe("protected_last_account");
        expect(qDisabled).toBe(0);
        qEng.stop();
      } finally {
        fs.rmSync(qDir, { recursive: true, force: true });
      }

      // 10. Non-retryable 429/401/token_revoked errors short-circuit immediately & abort parallel sibling samples
      expect(isNonRetryableSampleError("HTTP 429: usage_limit_reached")).toBe(true);
      expect(isNonRetryableSampleError("HTTP 401 Unauthorized")).toBe(true);
      expect(isNonRetryableSampleError("Encountered invalidated oauth token (token_revoked)")).toBe(true);
      expect(isNonRetryableSampleError("Post .../responses: EOF (502)")).toBe(false);
      let fatalCalls = 0;
      let siblingAborted = false;
      const fatalDet = new LocalFingerprintDetector({
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:20801" }, bank: { autoCheck: false } }),
        dataDir: dir,
        generateChallengesImpl: () => [
          { id: "c1", expected_count: 300, prompt: "p1" },
          { id: "c2", expected_count: 300, prompt: "p2" },
          { id: "c3", expected_count: 300, prompt: "p3" },
        ],
        requestSampleImpl: async (_cfg, ch) => {
          fatalCalls++;
          if (ch.id === "c1") {
            return { state: "failed", text: "", raw_text: "", count: 0, expected_count: 300, error: "HTTP 429 usage_limit_reached" };
          }
          await new Promise((r) => setTimeout(r, 500));
          return { state: "complete", text: "1 2 3", raw_text: "1 2 3", count: 300, expected_count: 300 };
        },
      });
      fatalDet.detector = { builtAt: "2026-12-22T00:00:00Z", analyze: () => ({ decision: "scored", results: [] }) };
      fatalDet.bankMeta = { builtAt: "2026-12-22T00:00:00Z", checkedAtMs: Date.now(), modelCount: 89, version: "a".repeat(64) };
      fatalDet.catalogCache = { at: Date.now(), url: "http://127.0.0.1:20801", apiKey: "", models: [{ id: "codex/gpt-6.3-astra", nativeEndpoints: ["/v1/responses"] }], accounts: [] };
      try {
        const fJob = await fatalDet.runSingleDetection(
          { model: "codex/gpt-6.3-astra", sampleParallel: 1, retryOnError: 2 },
          { sampleRetryDelayMs: 5 },
        );
        expect(fJob.state).toBe("failed");
        expect(fatalCalls).toBe(1);

        // Parallel mode: fatal error in c1 aborts sibling c2 fast without waiting 500ms
        const t0 = Date.now();
        const fJobPar = await fatalDet.runSingleDetection(
          { model: "codex/gpt-6.3-astra", sampleParallel: 2, retryOnError: 2 },
          { sampleRetryDelayMs: 5 },
        );
        siblingAborted = Date.now() - t0 < 350;
        expect(fJobPar.state).toBe("failed");
        expect(siblingAborted).toBe(true);
      } finally {
        await fatalDet.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hardening: smart schedule jump, task start lock, keyless auth cache, midnight time, and state preservation", async () => {
    const dir = makeTmpDir();
    try {
      // 1. computeNextPatrolTimeMs jumps directly to next work window instead of 60s spin loop
      // 2026-12-25T14:05:00Z == Friday 22:05 Asia/Shanghai -> next weekday 08:00 is Monday 2026-12-28 08:00:05 CST (00:00:05Z)
      const friNight = Date.parse("2026-12-25T14:05:00Z");
      const nextMonMs = computeNextPatrolTimeMs(
        { intervalMinutes: 120, workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 },
        "2026-12-25T10:00:00Z",
        friNight,
      );
      expect(nextMonMs - friNight).toBeGreaterThan(50 * 3600 * 1000);
      expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, new Date(nextMonMs))).toBe(true);

      // 2. fmtBeijingTime renders midnight as 00:05 (never 24:05) & webhook rejects JSON array headers
      expect(fmtBeijingTime("2026-12-27T16:05:00Z")).toBe("12-28 00:05");
      const badHdrRes = await dispatchNotifications(
        { webhook: { enabled: true, url: "https://hook.example/a", headersJson: '["not-an-object"]' } },
        { type: "test", at: new Date().toISOString() },
        async () => new Response("ok", { status: 200 }),
      );
      expect(badHdrRes[0].ok).toBe(false);
      expect(badHdrRes[0].error).toContain("必须为 JSON 对象");

      // 3. Keyless local MagpieClient caches authentication instead of re-probing on every call
      let keylessProbes = 0;
      const keylessClient = new MagpieClient({
        getConfig: () => ({ connection: { magpieWebUrl: "http://127.0.0.1:20800", magpieWebKey: "" } }),
        fetchImpl: async () => {
          keylessProbes++;
          return new Response(JSON.stringify({ providers: [] }), { status: 200 });
        },
      });
      await keylessClient.authenticate();
      await keylessClient.authenticate();
      await keylessClient.authenticate();
      expect(keylessProbes).toBe(1);

      // 4. StateStore prunes expired proxyRiskAlerts & speedTriggerCooldowns on save
      const ss = new StateStore(dir);
      ss.state.proxyRiskAlerts.old = { at: new Date(Date.now() - 48 * 3600 * 1000).toISOString(), count: 2 };
      ss.state.proxyRiskAlerts.fresh = { at: new Date().toISOString(), count: 2 };
      ss.state.speedTriggerCooldowns.old = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
      ss.state.speedTriggerCooldowns.fresh = new Date().toISOString();
      ss.save();
      expect(ss.state.proxyRiskAlerts.old).toBeUndefined();
      expect(ss.state.proxyRiskAlerts.fresh).toBeDefined();
      expect(ss.state.speedTriggerCooldowns.old).toBeUndefined();
      expect(ss.state.speedTriggerCooldowns.fresh).toBeDefined();

      // 5. Async speed watch scans and caches by stat (mtimeMs, size)
      const usagePath = path.join(dir, "usage.jsonl");
      const nowMs = Date.now();
      const lines = [];
      for (let i = 0; i < 6; i++) {
        lines.push(JSON.stringify({ t: new Date(nowMs - (i + 1) * 60000).toISOString(), status: 200, provider: "codex", providerAccount: "u@example.com", req: "codex/gpt-6.3-astra", out: 200, flow_ms: 2000 }));
      }
      fs.writeFileSync(usagePath, lines.join("\n") + "\n", "utf8");
      const sw1 = await scanUsageSpeedAsync({ usageLogPath: usagePath, nowMs });
      const sw2 = await scanUsageSpeedAsync({ usageLogPath: usagePath, nowMs });
      expect(sw1.logFound).toBe(true);
      expect(sw1.metrics["codex::u@example.com::gpt-6.3-astra"]?.recentMedianTps).toBe(100);
      expect(sw2.metrics["codex::u@example.com::gpt-6.3-astra"]?.recentMedianTps).toBe(100);

      // 6. Already-fused/disabled degraded account preserves degraded prediction on transient sample error
      const cs = new ConfigStore(dir);
      expect(cs.get().notifications.notifyOnDegraded).toBe(true);
      cs.save({
        schedule: { enabled: false },
        notifications: { notifyOnDegraded: false },
        targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
      });
      expect(cs.get().notifications.notifyOnDegraded).toBe(false);
      ss.state.accountStates["codex::fused@example.com::codex/gpt-6.3-astra"] = {
        provider: "codex",
        account: "fused@example.com",
        model: "codex/gpt-6.3-astra",
        status: "degraded",
        lastPrediction: "gpt-5.6-luna",
        lastProbability: 0.999,
      };
      ss.save();

      let resolveCalls = 0;
      let reschedulePatrolCalls = 0;
      let rescheduleAuxCalls = 0;
      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: {
          handlesSampleRetries: true,
          checkHealth: async () => ({ ok: true }),
          getModelsAndAccounts: async () => ({ models: [] }),
          runSingleDetection: async () => {
            await new Promise((r) => setTimeout(r, 40));
            return makeJob({ id: "j-err", state: "failed", targetState: "failed", decision: null });
          },
        },
        magpieClient: {
          checkHealth: async () => ({ ok: true }),
          getSubscriptionProviders: async () => {
            resolveCalls++;
            return [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "ok@example.com", enabled: true }] }];
          },
        },
        notifyFn: async () => [],
      });
      const errOut = await eng.executeCheck(
        { rule: { allowedPredictions: [] }, provider: "codex", providerName: "ChatGPT", agent: "codex", account: "fused@example.com", accountEnabled: false, model: "codex/gpt-6.3-astra" },
        { phase: "primary", trigger: "manual_single" },
      );
      expect(errOut.status).toBe("error");
      expect(ss.state.accountStates["codex::fused@example.com::codex/gpt-6.3-astra"].status).toBe("degraded");
      expect(ss.state.accountStates["codex::fused@example.com::codex/gpt-6.3-astra"].lastPrediction).toBe("gpt-5.6-luna");

      // 7. Server atomic task lock prevents concurrent double patrols, resolves items once, and UI-only config edits don't reset timers
      const origReschedPatrol = eng.reschedulePatrol.bind(eng);
      const origReschedAux = eng.rescheduleAuxTimers.bind(eng);
      eng.reschedulePatrol = (...a) => { reschedulePatrolCalls++; return origReschedPatrol(...a); };
      eng.rescheduleAuxTimers = (...a) => { rescheduleAuxCalls++; return origReschedAux(...a); };

      const srv = await startGuardServer({
        port: 0,
        configStore: cs,
        stateStore: ss,
        fpClient: eng.fpClient,
        magpieClient: eng.magpieClient,
        engine: eng,
      });
      try {
        const authHeaders = { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" };
        // Toggling maskAccounts should NOT reset patrol or aux timers
        const rMask = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({ maskAccounts: true }),
        });
        expect(rMask.status).toBe(200);
        expect(reschedulePatrolCalls).toBe(0);
        expect(rescheduleAuxCalls).toBe(0);

        // Two simultaneous POST /api/patrol/run -> strictly 1x 202 + 1x 409, and resolvePatrolItems called only once
        resolveCalls = 0;
        const [p1, p2] = await Promise.all([
          fetch(`http://127.0.0.1:${srv.port}/api/patrol/run`, { method: "POST", headers: authHeaders }),
          fetch(`http://127.0.0.1:${srv.port}/api/patrol/run`, { method: "POST", headers: authHeaders }),
        ]);
        const statuses = [p1.status, p2.status].sort((a, b) => a - b);
        expect(statuses).toEqual([202, 409]);
        await eng.queue;
        expect(resolveCalls).toBe(1);
      } finally {
        eng.stop();
        await srv.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("job detail storage, detector prompts, engine persistence, and GET /api/jobs/:id", async () => {
    const dir = makeTmpDir();
    try {
      // 1. Storage validation, save/read, and maxJobFiles pruning
      expect(isValidJobId("fg-1234_abc.0")).toBe(true);
      expect(isValidJobId("../etc/passwd")).toBe(false);
      expect(isValidJobId("a/b")).toBe(false);
      expect(isValidJobId("..")).toBe(false);
      expect(isValidJobId("")).toBe(false);

      const ss = new StateStore(dir, { maxJobFiles: 3 });
      expect(ss.saveJobDetail({ id: "../escape", samples: [] })).toBe(false);
      for (let i = 1; i <= 5; i++) {
        await new Promise((r) => setTimeout(r, 12));
        expect(ss.saveJobDetail({ id: `fg-job-${i}`, model: "codex/gpt-6.3-astra", samples: [{ index: 1, prompt: `Q${i}`, rawText: `A${i}` }] })).toBe(true);
      }
      const files = fs.readdirSync(path.join(dir, "jobs")).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(3);
      expect(ss.getJobDetail("fg-job-5")?.samples?.[0]?.prompt).toBe("Q5");
      expect(ss.getJobDetail("fg-job-1")).toBeNull();
      expect(ss.getJobDetail("../state")).toBeNull();

      // 2. LocalFingerprintDetector preserves prompt & raw_text on every sample
      const det = new LocalFingerprintDetector({
        dataDir: dir,
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:9", bankSource: dir }, bank: { autoCheck: false } }),
        loadDetectorImpl: async () => ({
          builtAt: "2026-12-28T00:00:00Z",
          analyze: () => ({
            decision: "scored",
            prediction: "gpt-6.3-astra",
            prediction_name: "GPT-6.3 Astra",
            results: [{ model: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", probability: 0.99, score: 4.2 }],
          }),
        }),
        generateChallengesImpl: () => [
          { id: "c1", expected_count: 300, prompt: "Prompt 1 text" },
          { id: "c2", expected_count: 305, prompt: "Prompt 2 text" },
          { id: "c3", expected_count: 310, prompt: "Prompt 3 text" },
        ],
        requestSampleImpl: async (_cfg, ch) => ({
          state: "complete",
          text: "12, 45, 78",
          raw_text: "12, 45, 78 (raw)",
          count: ch.expected_count,
          expected_count: ch.expected_count,
          first_byte_ms: 420,
          response_model: "gpt-6.3-astra",
          response_id: `resp-${ch.id}`,
          error: null,
        }),
      });
      det.proxy.ensureStarted = async () => 19999;
      det.proxy.registerRoute = () => ({ token: "t", provenance: { session: "s", requestedModel: "codex/gpt-6.3-astra", mismatch: false } });
      det.proxy.unregisterRoute = () => {};
      det.lookupRouteProvenance = async () => {};
      det.getModelsAndAccounts = async () => ({ models: [{ id: "codex/gpt-6.3-astra", nativeEndpoints: ["responses"] }], accounts: [] });

      const detJob = await det.runSingleDetection({ model: "codex/gpt-6.3-astra", account: "alice@example.com" });
      expect(detJob.results[0].samples.length).toBe(3);
      expect(detJob.results[0].samples[0].prompt).toBe("Prompt 1 text");
      expect(detJob.results[0].samples[1].prompt).toBe("Prompt 2 text");
      expect(detJob.results[0].samples[2].raw_text).toBe("12, 45, 78 (raw)");

      // 3. Engine persists full details for both runProbeOnly & executeCheck without bloating probeHistory
      const cs = new ConfigStore(dir);
      cs.save({ schedule: { enabled: false }, targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }] });
      const ssFull = new StateStore(dir);
      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ssFull,
        fpClient: det,
        magpieClient: {
          checkHealth: async () => ({ ok: true }),
          getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "alice@example.com", enabled: true }] }],
        },
        notifyFn: async () => [],
      });

      const probe = await eng.runProbeOnly({ model: "codex/gpt-6.3-astra", account: "alice@example.com", skipHealthCheck: true });
      expect(probe.verdict).toBe("ok");
      // probeHistory stays lean (no prompt/rawText)
      expect(ssFull.state.probeHistory[0].samples[0].prompt).toBeUndefined();
      // Full detail saved in jobs/<id>.json
      const savedProbe = ssFull.getJobDetail(probe.id);
      expect(savedProbe?.samples?.length).toBe(3);
      expect(savedProbe?.samples?.[0]?.prompt).toBe("Prompt 1 text");
      expect(savedProbe?.samples?.[0]?.rawText).toBe("12, 45, 78 (raw)");

      const checkOut = await eng.executeCheck(
        { rule: { allowedPredictions: [] }, provider: "codex", providerName: "ChatGPT", agent: "codex", account: "alice@example.com", accountEnabled: true, model: "codex/gpt-6.3-astra" },
        { phase: "primary", trigger: "manual" },
      );
      expect(checkOut.status).toBe("ok");
      const patrolJobId = checkOut.evaluation.jobId;
      expect(ssFull.getJobDetail(patrolJobId)?.samples?.[2]?.prompt).toBe("Prompt 3 text");

      // 4. Server GET /api/jobs/:id enforces auth, validation, 404, and returns 200 payload
      const srv = await startGuardServer({
        port: 0,
        configStore: cs,
        stateStore: ssFull,
        fpClient: det,
        magpieClient: eng.magpieClient,
        engine: eng,
      });
      try {
        const unauth = await fetch(`http://127.0.0.1:${srv.port}/api/jobs/${encodeURIComponent(probe.id)}`);
        expect(unauth.status).toBe(401);

        const authHeaders = { Authorization: `Bearer ${srv.token}` };
        const bad = await fetch(`http://127.0.0.1:${srv.port}/api/jobs/${encodeURIComponent("..bad..id")}`, { headers: authHeaders });
        expect(bad.status).toBe(400);

        const missing = await fetch(`http://127.0.0.1:${srv.port}/api/jobs/fg-does-not-exist`, { headers: authHeaders });
        expect(missing.status).toBe(404);

        const okRes = await fetch(`http://127.0.0.1:${srv.port}/api/jobs/${encodeURIComponent(patrolJobId)}`, { headers: authHeaders });
        expect(okRes.status).toBe(200);
        const body = await okRes.json();
        expect(body.ok).toBe(true);
        expect(body.job.id).toBe(patrolJobId);
        expect(body.job.samples[0].prompt).toBe("Prompt 1 text");
        expect(body.job.samples[0].rawText).toBe("12, 45, 78 (raw)");
        expect(body.job.samples[0].text).toBe("12, 45, 78");
      } finally {
        eng.stop();
        await srv.close();
        await det.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queued rechecks stay visible until execution and same-patrol alerts merge into one notification", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      cs.save({
        schedule: { enabled: false, delayBetweenTargetsSec: 0 },
        recheck: { enabled: true, delayMinutes: 0.1 },
        fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
        targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
      });
      const ss = new StateStore(dir);
      const disabled = new Set();
      const sent = [];
      let sawQueuedRecheck = false;

      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: {
          handlesSampleRetries: true,
          checkHealth: async () => ({ ok: true }),
          runSingleDetection: async ({ account }) => {
            if (account === "ok@example.com") {
              await new Promise((r) => setTimeout(r, 150));
              const snap = eng.getRuntimeSnapshot();
              if (snap.pendingRechecks.length === 2 && snap.pendingRechecks.every((p) => p.queued === true)) {
                sawQueuedRecheck = true;
              }
              return makeJob({ id: "j-ok", prediction: "gpt-6.3-astra", probability: 0.99 });
            }
            return makeJob({ id: `j-${account}`, prediction: "gpt-5.6-luna", probability: 0.999 });
          },
        },
        magpieClient: {
          getSubscriptionProviders: async () => [{
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            accounts: [
              { user: "bad1@example.com", enabled: !disabled.has("bad1@example.com") },
              { user: "bad2@example.com", enabled: !disabled.has("bad2@example.com") },
              { user: "ok@example.com", enabled: true },
            ],
          }],
          disableAccount: async ({ user }) => {
            disabled.add(user);
          },
        },
        notifyFn: async (_cfg, event) => {
          sent.push(event);
          return [{ channel: "dingtalk", ok: true }];
        },
      });

      try {
        const origSchedule = eng.scheduleRecheck.bind(eng);
        eng.scheduleRecheck = (item, ev, opts) => {
          const due = origSchedule(item, ev, opts);
          const key = `${item.provider}::${item.account}::${item.model}`;
          const rec = ss.state.pendingRechecks[key];
          eng.armRecheckTimer(key, rec, 40);
          return due;
        };

        await eng.runPatrol({ trigger: "manual" });
        for (let i = 0; i < 40 && (eng.isBusy() || eng.pendingRechecks.size > 0); i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        await eng.queue;

        expect(sawQueuedRecheck).toBe(true);
        expect(disabled.has("bad1@example.com")).toBe(true);
        expect(disabled.has("bad2@example.com")).toBe(true);
        expect(sent.length).toBe(1);
        expect(sent[0].title).toBe("🚨 本轮 2 个账号降智已熔断");
        expect(sent[0].batchItems?.length).toBe(2);
        expect(sent[0].poolSummary).toBe("剩 1 个可用");

        const rendered = buildNotificationContent(sent[0]);
        expect(rendered.markdown).toContain("**模型**：gpt-6.3-astra → **gpt-5.6-luna**");
        expect(rendered.markdown).toContain("**处置**：已停用（剩 1 个可用）");
        expect(rendered.markdown).toContain("1. bad1@example.com · 99.9%");
        expect(rendered.markdown).toContain("2. bad2@example.com · 99.9%");

        // Large batch (>10 items) caps display at 10 + overflow hint, and channel senders enforce byte/char limits
        const bigBatch = buildNotificationContent({
          type: "confirmed_degraded",
          level: "critical",
          at: new Date().toISOString(),
          title: "🚨 本轮 15 个账号降智已熔断",
          poolSummary: "剩 1 个可用",
          batchItems: Array.from({ length: 15 }, (_, i) => ({
            account: `user${i + 1}@example.com`,
            model: "codex/gpt-6.3-astra",
            prediction: "gpt-5.6-luna",
            probability: 0.999,
            fuseAction: "fused",
            shortAction: "已停用",
          })),
        });
        expect(bigBatch.markdown).toContain("10. user10@example.com · 99.9%");
        expect(bigBatch.markdown).not.toContain("11. user11@example.com");
        expect(bigBatch.markdown).toContain("其余 5 个账号请查看面板");

        // Oversized custom content is safely clipped under WeCom (4096 bytes) & Bark (APNs) limits
        const payloads = [];
        await dispatchNotifications(
          {
            wecom: { enabled: true, webhook: "https://wc.example/send" },
            bark: { enabled: true, server: "https://bark.example", deviceKey: "k1" },
          },
          {
            type: "daily_digest",
            level: "info",
            at: new Date().toISOString(),
            title: "📊 超长简报测试",
            customLines: Array.from({ length: 80 }, (_, i) => `**条目 ${i + 1}**：${"测试内容数据".repeat(12)}`),
          },
          async (url, init) => {
            payloads.push({ url, body: JSON.parse(init.body) });
            return new Response(JSON.stringify({ errcode: 0, code: 200 }), { status: 200 });
          },
        );
        const wcText = payloads.find((p) => p.url.includes("wc.example"))?.body?.markdown?.content || "";
        const bkText = payloads.find((p) => p.url.includes("bark.example"))?.body?.body || "";
        expect(Buffer.byteLength(wcText, "utf8")).toBeLessThanOrEqual(3800);
        expect(bkText.length).toBeLessThanOrEqual(1200);
        expect(wcText).toContain("内容过长已省略");
        expect(bkText).toContain("内容过长已省略");
      } finally {
        eng.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resilience: .bak auto-recovery, config validation, manual-check recheck cancel, abort race, quota coalescing, and utils.js serving", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fg-resilience-"));
    try {
      // 1. ConfigStore & StateStore .bak recovery + corrupt quarantine
      const cs = new ConfigStore(dir);
      cs.save({ schedule: { intervalMinutes: 90 }, targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra" }] });
      cs.save({ schedule: { intervalMinutes: 45 } });
      expect(fs.existsSync(path.join(dir, "config.json.bak"))).toBe(true);
      fs.writeFileSync(path.join(dir, "config.json"), "{corrupt-json", "utf8");
      const csRecovered = new ConfigStore(dir);
      expect(csRecovered.get().targets.length).toBe(1);
      expect(csRecovered.get().schedule.intervalMinutes).toBe(90);
      expect(fs.readdirSync(dir).some((f) => f.startsWith("config.json.corrupt-"))).toBe(true);

      const ss = new StateStore(dir);
      ss.addEvent({ type: "check_ok", level: "success", title: "first" });
      ss.addEvent({ type: "check_ok", level: "success", title: "second" });
      expect(fs.existsSync(path.join(dir, "state.json.bak"))).toBe(true);
      fs.writeFileSync(path.join(dir, "state.json"), "{{broken", "utf8");
      const ssRecovered = new StateStore(dir);
      expect(ssRecovered.state.events.length).toBeGreaterThanOrEqual(1);
      expect(fs.readdirSync(dir).some((f) => f.startsWith("state.json.corrupt-"))).toBe(true);

      // 2. Manual check returning ok cancels stale pending recheck (case-insensitive key)
      let verdict = "degraded";
      const eng = new GuardEngine({
        configStore: csRecovered,
        stateStore: ssRecovered,
        fpClient: {
          checkHealth: async () => ({ ok: true }),
          getModelsAndAccounts: async () => ({ models: [{ id: "codex/gpt-6.3-astra", provider: "codex" }], accounts: [] }),
          runSingleDetection: async () =>
            makeJob({
              id: `job-${Date.now()}-${Math.random()}`,
              prediction: verdict === "degraded" ? "gpt-5.6-luna" : "gpt-6.3-astra",
              probability: 0.99,
            }),
        },
        magpieClient: {
          getSubscriptionProviders: async () => [
            { id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "Alice@Example.com", enabled: true }] },
          ],
        },
        notifyFn: async () => [],
      });
      try {
        await eng.runSingleCheckNow({ provider: "codex", account: "Alice@Example.com", model: "codex/gpt-6.3-astra" });
        expect(eng.pendingRechecks.size).toBe(1);
        verdict = "ok";
        await eng.runSingleCheckNow({ provider: "codex", account: "alice@example.com", model: "codex/gpt-6.3-astra" });
        expect(eng.pendingRechecks.size).toBe(0);
        expect(Object.keys(ssRecovered.state.pendingRechecks).length).toBe(0);
      } finally {
        eng.stop();
      }

      // 3. Instant abort race even if requestSampleImpl hangs forever
      const det = new LocalFingerprintDetector({
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:1", bankSource: dir }, bank: { autoCheck: false } }),
        dataDir: dir,
        loadDetectorImpl: async () => ({ builtAt: "2026-12-28", analyze: () => ({ decision: "scored", prediction: "gpt-6.3-astra", results: [] }) }),
        generateChallengesImpl: () => [{ id: "c1", prompt: "p1", expected_count: 10 }, { id: "c2", prompt: "p2", expected_count: 10 }, { id: "c3", prompt: "p3", expected_count: 10 }],
        requestSampleImpl: () => new Promise(() => {}),
      });
      try {
        const ctrl = new AbortController();
        const t0 = Date.now();
        setTimeout(() => ctrl.abort(), 40);
        const job = await det.runSingleDetection({ model: "codex/gpt-6.3-astra", api: "responses", deadlineSeconds: 60 }, { signal: ctrl.signal });
        expect(job.state).toBe("cancelled");
        expect(Date.now() - t0).toBeLessThan(1500);
      } finally {
        await det.close();
      }

      // 4. MagpieClient coalesces concurrent getQuotasMap calls
      let quotaHits = 0;
      const mc = new MagpieClient({
        getConfig: () => ({ connection: { magpieWebUrl: "http://127.0.0.1:29999", magpieWebKey: "" } }),
        fetchImpl: async (url) => {
          if (String(url).includes("/api/providers")) {
            return new Response(JSON.stringify({ providers: [] }), { status: 200 });
          }
          if (String(url).includes("/api/usage/quotas")) {
            quotaHits++;
            await new Promise((r) => setTimeout(r, 40));
            return new Response(
              JSON.stringify([{ provider: "codex", user: "a@example.com", windows: [{ name: "7 days", used: 10, remaining: 90 }] }]),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 404 });
        },
      });
      const [m1, m2, m3] = await Promise.all([mc.getQuotasMap(), mc.getQuotasMap(), mc.getQuotasMap()]);
      expect(quotaHits).toBe(1);
      expect(m1.size).toBe(1);
      expect(m2.size).toBe(1);
      expect(m3.size).toBe(1);

      // 5. Server validates PUT /api/config and serves ui/utils.js with nosniff
      const srv = await startGuardServer({
        port: 0,
        configStore: csRecovered,
        stateStore: ssRecovered,
        fpClient: { checkHealth: async () => ({ ok: true }), getModelsAndAccounts: async () => ({ models: [] }) },
        magpieClient: { checkHealth: async () => ({ ok: true }), getSubscriptionProviders: async () => [] },
        engine: eng,
      });
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const utilsRes = await fetch(`${base}/utils.js`);
        expect(utilsRes.status).toBe(200);
        expect(utilsRes.headers.get("x-content-type-options")).toBe("nosniff");

        const badHeadersRes = await fetch(`${base}/api/config`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ notifications: { webhook: { headersJson: "{bad-json" } } }),
        });
        expect(badHeadersRes.status).toBe(400);

        const badHoursRes = await fetch(`${base}/api/config`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ schedule: { onlyWorkHours: true, workStartHour: 10, workEndHour: 10 } }),
        });
        expect(badHoursRes.status).toBe(400);

        const badUrlRes = await fetch(`${base}/api/config`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ connection: { gatewayUrl: "ftp://invalid" } }),
        });
        expect(badUrlRes.status).toBe(400);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("master switch (enabled: false) pauses all background automation while preserving sub-settings", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      expect(cs.get().enabled).toBe(true);
      cs.save({
        enabled: true,
        schedule: { enabled: true, intervalMinutes: 60 },
        cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
        speedWatch: { enabled: true, intervalMinutes: 15, spikePercent: 20 },
        digest: { enabled: true, hour: 9 },
        targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
      });
      const ss = new StateStore(dir);
      ss.state.fusedAccounts["codex::fused@example.com"] = {
        provider: "codex",
        agent: "codex",
        account: "fused@example.com",
        model: "codex/gpt-6.3-astra",
        fusedAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
        restoredAt: null,
      };
      ss.save();

      let detections = 0;
      let digestSent = 0;
      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: {
          handlesSampleRetries: true,
          checkHealth: async () => ({ ok: true }),
          getModelsAndAccounts: async () => ({ models: [] }),
          runSingleDetection: async () => {
            detections++;
            return makeJob({ id: `j-${detections}` });
          },
        },
        magpieClient: {
          checkHealth: async () => ({ ok: true }),
          getSubscriptionProviders: async () => [{
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            accounts: [
              { user: "ok@example.com", enabled: true },
              { user: "fused@example.com", enabled: false },
            ],
          }],
        },
        notifyFn: async () => {
          digestSent++;
          return [{ channel: "dingtalk", ok: true }];
        },
        scanSpeedFn: async () => ({
          logFound: true,
          metrics: { "codex::ok@example.com::gpt-6.3-astra": { recentMedianTps: 90 } },
          anomalies: [{ provider: "codex", account: "ok@example.com", modelBase: "gpt-6.3-astra", reason: "spike" }],
        }),
      });

      const srv = await startGuardServer({
        port: 0,
        configStore: cs,
        stateStore: ss,
        fpClient: eng.fpClient,
        magpieClient: eng.magpieClient,
        engine: eng,
      });

      try {
        eng.rescheduleAll();
        ss.state.accountStates["codex::ok@example.com::codex/gpt-6.3-astra"] = {
          provider: "codex",
          account: "ok@example.com",
          model: "codex/gpt-6.3-astra",
          status: "suspect",
          recheckDueAt: new Date(Date.now() + 180000).toISOString(),
        };
        eng.scheduleRecheck(
          { provider: "codex", providerName: "ChatGPT", agent: "codex", account: "ok@example.com", model: "codex/gpt-6.3-astra" },
          { prediction: "gpt-5.6-luna", probability: 0.99 },
        );
        expect(eng.getRuntimeSnapshot().guardEnabled).toBe(true);
        expect(eng.patrolTimer).not.toBeNull();
        expect(eng.cooldownTimer).not.toBeNull();
        expect(eng.speedTimer).not.toBeNull();
        expect(eng.digestTimer).not.toBeNull();
        expect(eng.pendingRechecks.size).toBe(1);

        // Flip master switch OFF via API
        const offRes = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        });
        expect(offRes.status).toBe(200);
        const offBody = await offRes.json();
        expect(offBody.config.enabled).toBe(false);
        expect(eng.getRuntimeSnapshot().guardEnabled).toBe(false);
        // Sub-settings are preserved intact
        expect(offBody.config.schedule.enabled).toBe(true);
        expect(offBody.config.speedWatch.enabled).toBe(true);
        expect(offBody.config.cooldownRecheck.enabled).toBe(true);

        // All background timers, pending rechecks, and stale recheckDueAt immediately stopped/cleared
        expect(eng.patrolTimer).toBeNull();
        expect(eng.nextPatrolAt).toBeNull();
        expect(eng.cooldownTimer).toBeNull();
        expect(eng.speedTimer).toBeNull();
        expect(eng.digestTimer).toBeNull();
        expect(eng.pendingRechecks.size).toBe(0);
        expect(ss.state.accountStates["codex::ok@example.com::codex/gpt-6.3-astra"].recheckDueAt).toBeNull();

        // Background triggers & queued speed_watch checks are all no-ops while paused
        await eng.runScheduledPatrol();
        const swRes = await eng.runSpeedWatchScan({ manual: false });
        const swQueued = await eng.runSingleCheckNow({
          provider: "codex",
          account: "ok@example.com",
          model: "codex/gpt-6.3-astra",
          trigger: "speed_watch",
          skipHealthCheck: true,
        });
        const cdRes = await eng.runDueCooldownRechecks({ force: false });
        const dgRes = await eng.maybeSendDailyDigest(new Date("2026-12-29T02:00:00Z"));
        expect(swRes.scanned).toBe(false);
        expect(swQueued.status).toBe("cancelled");
        expect(cdRes).toEqual([]);
        expect(dgRes).toBe(false);
        expect(detections).toBe(0);
        expect(digestSent).toBe(0);

        // Flip master switch back ON -> all timers resume automatically with preserved settings
        const onRes = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        });
        expect(onRes.status).toBe(200);
        expect(eng.getRuntimeSnapshot().guardEnabled).toBe(true);
        expect(eng.patrolTimer).not.toBeNull();
        expect(eng.cooldownTimer).not.toBeNull();
        expect(eng.speedTimer).not.toBeNull();
        expect(eng.digestTimer).not.toBeNull();

        // Scheduled patrol queued behind a manual patrol skips duplicate execution inside serial queue
        detections = 0;
        const pManual = eng.runPatrol({ trigger: "manual", skipHealthCheck: true });
        const pSched = eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        const [manualRes, schedRes] = await Promise.all([pManual, pSched]);
        expect(manualRes.total).toBe(1);
        expect(schedRes.skipped).toBe("recent");
        expect(detections).toBe(1);

        // Server close completes promptly even with active keep-alive / SSE connections
        const sseCtrl = new AbortController();
        const sseRes = await fetch(`http://127.0.0.1:${srv.port}/api/events?token=${srv.token}`, { signal: sseCtrl.signal });
        expect(sseRes.status).toBe(200);
        const closeStart = Date.now();
        await srv.close();
        expect(Date.now() - closeStart).toBeLessThan(1500);
        sseCtrl.abort();
      } finally {
        eng.stop();
        await srv.close().catch(() => {});
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("manual pause preserves degraded status while clearing transient fuse/recheck metadata, and restore resets cleanly", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      const ss = new StateStore(dir);
      const stKey = "codex::lu@example.com::codex/gpt-6.3-astra";
      ss.state.accountStates[stKey] = {
        provider: "codex",
        providerName: "ChatGPT",
        agent: "codex",
        account: "lu@example.com",
        model: "codex/gpt-6.3-astra",
        status: "degraded",
        lastPrediction: "gpt-5.6-luna",
        lastProbability: 0.995,
        lastFuseAction: "protected_last_account",
        lastFuseSummary: "⚠️ 触发保底保护：停用后剩余可用账号仅 0 个（低于保底阈值 1 个），已跳过停用，请及时补号或手动处理",
      };
      ss.save();

      let enabledState = true;
      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: { handlesSampleRetries: true, checkHealth: async () => ({ ok: true }) },
        magpieClient: {
          getSubscriptionProviders: async () => [{
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            accounts: [{ user: "lu@example.com", enabled: enabledState }],
          }],
          disableAccount: async () => { enabledState = false; },
          enableAccount: async () => { enabledState = true; },
        },
        notifyFn: async () => [],
      });

      await eng.pauseAccountManual({ provider: "codex", agent: "codex", account: "lu@example.com" });
      expect(enabledState).toBe(false);
      expect(ss.state.accountStates[stKey].status).toBe("degraded");
      expect(ss.state.accountStates[stKey].lastPrediction).toBe("gpt-5.6-luna");
      expect(ss.state.accountStates[stKey].lastFuseAction).toBeNull();
      expect(ss.state.accountStates[stKey].lastFuseSummary).toBeNull();

      await eng.restoreAccount({ provider: "codex", agent: "codex", account: "lu@example.com" });
      expect(enabledState).toBe(true);
      expect(ss.state.accountStates[stKey].status).toBe("restored");
      expect(ss.state.accountStates[stKey].lastFuseAction).toBeNull();
      expect(ss.state.accountStates[stKey].lastFuseSummary).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("server error responses include CORS headers for Origin: null and surface friendly last-account error", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      const ss = new StateStore(dir);
      const mockFetch = async (url) => {
        if (String(url).includes("/api/providers")) {
          return new Response(JSON.stringify({
            providers: [{
              id: "codex",
              name: "ChatGPT",
              account: { agent: "codex", logins: [{ user: "solo@example.com", on: true, active: true }] },
            }],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (String(url).includes("/api/login/off")) {
          return new Response(
            JSON.stringify({ error: "solo@example.com is the only codex account in use; turn another on first to pause it" }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      };
      const mc = new MagpieClient({
        getConfig: () => ({ connection: { magpieWebUrl: "http://127.0.0.1:20808", magpieWebKey: "" } }),
        fetchImpl: mockFetch,
      });
      mc.authenticated = true;
      mc.resolvedUrl = "http://127.0.0.1:20808";
      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: { handlesSampleRetries: true, checkHealth: async () => ({ ok: true }) },
        magpieClient: mc,
        notifyFn: async () => [],
      });
      const srv = await startGuardServer({
        port: 0,
        configStore: cs,
        stateStore: ss,
        fpClient: eng.fpClient,
        magpieClient: mc,
        engine: eng,
      });
      try {
        const res = await fetch(`http://127.0.0.1:${srv.port}/api/accounts/pause`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${srv.token}`,
            "Content-Type": "application/json",
            Origin: "null",
          },
          body: JSON.stringify({ provider: "codex", agent: "codex", account: "solo@example.com", hours: 0 }),
        });
        expect(res.status).toBe(400);
        expect(res.headers.get("access-control-allow-origin")).toBe("null");
        const body = await res.json();
        expect(body.error).toContain("Magpie 限制");
        expect(body.error).toContain("solo@example.com");
      } finally {
        eng.stop();
        await srv.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.9.18: mutually exclusive fuse recovery mode, restart-safe in-flight recheck, fresh retry prompt, usage-cap skip, and fast handoff", async () => {
    const dir = makeTmpDir();
    try {
      // 1. Mutually exclusive recovery mode normalization
      const cs = new ConfigStore(dir);
      expect(getFuseRecoveryMode(cs.get())).toBe("recheck_notify");

      cs.save({ fuse: { durationHours: 24 } });
      expect(getFuseRecoveryMode(cs.get())).toBe("timed");
      expect(cs.get().cooldownRecheck.enabled).toBe(false);
      expect(cs.get().cooldownRecheck.autoRestore).toBe(false);

      cs.save({ cooldownRecheck: { enabled: true, intervalHours: 8, autoRestore: true } });
      expect(getFuseRecoveryMode(cs.get())).toBe("recheck_auto");
      expect(cs.get().fuse.durationHours).toBe(0);
      expect(cs.get().cooldownRecheck.intervalHours).toBe(8);

      cs.save({ fuse: { durationHours: 0, minActiveAccounts: 0 }, cooldownRecheck: { enabled: false, autoRestore: true } });
      expect(getFuseRecoveryMode(cs.get())).toBe("manual");
      expect(cs.get().cooldownRecheck.autoRestore).toBe(false);
      expect(cs.get().fuse.minActiveAccounts).toBe(1);
      expect(validateConfigPatch({ fuse: { minActiveAccounts: 0 } })).toContain("至少为 1");
      expect(validateConfigPatch({ fuse: { minActiveAccounts: 1 } })).toBeNull();

      // 2. Mid-recheck process stop preserves pendingRechecks on disk so next boot resumes cleanly
      const recDir = makeTmpDir();
      try {
        const rcs = new ConfigStore(recDir);
        rcs.save({ schedule: { enabled: false }, recheck: { enabled: true, delayMinutes: 0.1 }, fuse: { enabled: false } });
        const rss1 = new StateStore(recDir);
        let startedResolve;
        const startedP = new Promise((r) => { startedResolve = r; });

        const eng1 = new GuardEngine({
          configStore: rcs,
          stateStore: rss1,
          fpClient: {
            handlesSampleRetries: true,
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async (_opts, { signal }) => {
              startedResolve();
              await new Promise((resolve) => {
                const t = setTimeout(resolve, 5000);
                signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
              });
              return makeJob({ id: "j-aborted", state: "cancelled", targetState: "cancelled", decision: null });
            },
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "sjz@example.com", enabled: true }] }],
          },
          notifyFn: async () => [],
        });

        eng1.scheduleRecheck(
          { provider: "codex", providerName: "ChatGPT", agent: "codex", account: "sjz@example.com", model: "codex/gpt-6.3-astra" },
          { prediction: "gpt-5.6-luna", probability: 0.99 },
        );
        // Trigger quickly for test
        const key = "codex::sjz@example.com::codex/gpt-6.3-astra";
        eng1.armRecheckTimer(key, rss1.state.pendingRechecks[key], 15);
        await startedP;
        // Mid-flight: hidden from duplicate pending list while running, but STILL persisted on disk!
        expect(eng1.getRuntimeSnapshot().pendingRechecks.length).toBe(0);
        expect(Object.keys(rss1.state.pendingRechecks)).toContain(key);
        // Simulate SIGTERM restart mid-recheck
        eng1.stop();
        await eng1.queue;
        // Disk state STILL holds pending recheck for the next process
        const rss2 = new StateStore(recDir);
        expect(Object.keys(rss2.state.pendingRechecks)).toContain(key);

        let resumedCalls = 0;
        const eng2 = new GuardEngine({
          configStore: rcs,
          stateStore: rss2,
          fpClient: {
            handlesSampleRetries: true,
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async () => {
              resumedCalls++;
              return makeJob({ id: "j-resumed", prediction: "gpt-6.3-astra", probability: 0.99 });
            },
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "sjz@example.com", enabled: true }] }],
          },
          notifyFn: async () => [],
        });
        eng2.restorePendingRechecks();
        expect(eng2.pendingRechecks.size).toBe(1);
        // Shorten timer to run right away and verify completion clears disk
        eng2.armRecheckTimer(key, rss2.state.pendingRechecks[key], 10);
        await new Promise((r) => setTimeout(r, 80));
        await eng2.queue;
        expect(resumedCalls).toBe(1);
        expect(Object.keys(rss2.state.pendingRechecks).length).toBe(0);
        expect(rss2.state.accountStates[eng2.resolveStateKey("codex", "sjz@example.com", "codex/gpt-6.3-astra")].status).toBe("healthy");
        eng2.stop();
      } finally {
        fs.rmSync(recDir, { recursive: true, force: true });
      }

      // 3. Fresh challenge prompt is regenerated on sample retry (avoids repeating content-filtered prompt)
      let genSeq = 0;
      const seenPrompts = [];
      const retryDet = new LocalFingerprintDetector({
        dataDir: dir,
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:9", bankSource: dir }, bank: { autoCheck: false } }),
        loadDetectorImpl: async () => ({
          builtAt: "2026-12-29T00:00:00Z",
          analyze: () => ({
            decision: "scored",
            prediction: "gpt-6.3-astra",
            prediction_name: "GPT-6.3 Astra",
            results: [{ model: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", probability: 0.99, score: 4.1 }],
          }),
        }),
        generateChallengesImpl: (count = 3, used = []) => {
          const out = [];
          for (let i = 0; i < count; i++) {
            genSeq++;
            const len = 295 + genSeq;
            out.push({ id: `ch-${genSeq}`, expected_count: used.includes(len) ? len + 10 : len, prompt: `Unique prompt #${genSeq}` });
          }
          return out;
        },
        requestSampleImpl: async (_cfg, ch) => {
          seenPrompts.push(ch.prompt);
          if (ch.id === "ch-1") {
            return { state: "failed", text: "", raw_text: "", count: 0, expected_count: ch.expected_count, error: "Invalid prompt: flagged by usage policy" };
          }
          return { state: "complete", text: "10, 20, 30", raw_text: "10, 20, 30", count: ch.expected_count, expected_count: ch.expected_count, error: null };
        },
      });
      retryDet.proxy.ensureStarted = async () => 19999;
      retryDet.proxy.registerRoute = () => ({ token: "t", provenance: { session: "s", requestedModel: "codex/gpt-6.3-astra", mismatch: false } });
      retryDet.proxy.unregisterRoute = () => {};
      retryDet.lookupRouteProvenance = async () => {};
      retryDet.getModelsAndAccounts = async () => ({ models: [{ id: "codex/gpt-6.3-astra", nativeEndpoints: ["responses"] }], accounts: [] });

      const retryJob = await retryDet.runSingleDetection(
        { model: "codex/gpt-6.3-astra", retryOnError: 1 },
        { sampleRetryDelayMs: 5 },
      );
      expect(retryJob.state).toBe("completed");
      expect(seenPrompts[0]).toBe("Unique prompt #1");
      expect(seenPrompts[1]).toBe("Unique prompt #4");
      expect(retryJob.results[0].samples[0].prompt).toBe("Unique prompt #4");

      // 4. Magpie usage-cap 429 during patrol skips cleanly without marking healthy account as red error
      expect(isMagpieQuotaCapError('HTTP 429: X-Magpie-Account: usage cap reached: every account that serves "gpt-6.3-astra" is held at the usage cap set on it')).toBe(true);
      expect(isMagpieQuotaCapError("HTTP 502 Bad Gateway")).toBe(false);

      const capDir = makeTmpDir();
      try {
        const capCs = new ConfigStore(capDir);
        capCs.save({
          schedule: { enabled: true },
          notifications: { notifyOnError: true },
          targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
        });
        const capSs = new StateStore(capDir);
        const stKey = "codex::capped@example.com::codex/gpt-6.3-astra";
        capSs.state.accountStates[stKey] = {
          provider: "codex",
          account: "capped@example.com",
          model: "codex/gpt-6.3-astra",
          status: "healthy",
          lastPrediction: "gpt-6.3-astra",
          lastProbability: 0.99,
        };
        capSs.save();

        let errAlerts = 0;
        const capEng = new GuardEngine({
          configStore: capCs,
          stateStore: capSs,
          fpClient: {
            handlesSampleRetries: true,
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async () => ({
              id: "j-cap",
              state: "failed",
              results: [{
                target: { model: "codex/gpt-6.3-astra", account: "capped@example.com" },
                state: "failed",
                samples: [{ state: "failed", error: 'HTTP 429: X-Magpie-Account: usage cap reached: every account that serves "gpt-6.3-astra" is held at the usage cap set on it' }],
                analysis: null,
                error: null,
              }],
            }),
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "capped@example.com", enabled: true }] }],
          },
          notifyFn: async () => { errAlerts++; return []; },
        });
        const pSum = await capEng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(pSum.skippedQuota).toBe(1);
        expect(pSum.error).toBe(0);
        expect(errAlerts).toBe(0);
        expect(capSs.state.accountStates[stKey].status).toBe("healthy");
        expect(capSs.state.events[0].type).toBe("check_skipped_quota");
        capEng.stop();
      } finally {
        fs.rmSync(capDir, { recursive: true, force: true });
      }

      // 5. Fast service handoff: new startGuardService takes over port immediately when old host closes
      const hDir = makeTmpDir();
      const freePort = await new Promise((resolve, reject) => {
        const s = http.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
          const p = s.address().port;
          s.close(() => resolve(p));
        });
      });
      try {
        const h1 = await startGuardService({ port: freePort, dataDir: hDir });
        const boundPort = h1.port;
        expect(boundPort).toBe(freePort);
        expect(h1.role).toBe("owner");
        // Close h1 and start h2 concurrently to simulate Magpie plugin-host reload
        const t0 = Date.now();
        const closeP = new Promise((r) => setTimeout(() => h1.close().then(r), 80));
        const h2 = await startGuardService({ port: boundPort, dataDir: hDir });
        await closeP;
        // Wait briefly if h2 initially attached right before h1 closed; with fast recovery it takes over well under 1s
        for (let i = 0; i < 20 && h2.role !== "owner"; i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(h2.role).toBe("owner");
        expect(Date.now() - t0).toBeLessThan(1200);
        const hRes = await fetch(`http://127.0.0.1:${boundPort}/_guard/health`);
        expect(hRes.status).toBe(200);
        await h2.close();
      } finally {
        fs.rmSync(hDir, { recursive: true, force: true });
      }

      // 6. Same-round cooldown recoveries merge into 1 concise notification (symmetric with fuse batching)
      const cdDir = makeTmpDir();
      try {
        const cdCs = new ConfigStore(cdDir);
        cdCs.save({
          schedule: { enabled: false },
          fuse: { enabled: true, durationHours: 0 },
          cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
          targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
        });
        const cdSs = new StateStore(cdDir);
        const oldIso = new Date(Date.now() - 14 * 3600 * 1000).toISOString();
        cdSs.state.fusedAccounts["codex::a1@icloud.com"] = {
          provider: "codex",
          providerName: "ChatGPT",
          agent: "codex",
          account: "a1@icloud.com",
          model: "codex/gpt-6.3-astra",
          fusedAt: oldIso,
          restoredAt: null,
        };
        cdSs.state.fusedAccounts["codex::a2@icloud.com"] = {
          provider: "codex",
          providerName: "ChatGPT",
          agent: "codex",
          account: "a2@icloud.com",
          model: "codex/gpt-6.3-astra",
          fusedAt: oldIso,
          restoredAt: null,
        };
        cdSs.save();

        const sentPayloads = [];
        const enabledUsers = [];
        const cdEng = new GuardEngine({
          configStore: cdCs,
          stateStore: cdSs,
          fpClient: {
            handlesSampleRetries: true,
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async ({ account }) => makeJob({ id: `j-${account}`, prediction: "gpt-6.3-astra", probability: account === "a1@icloud.com" ? 0.994 : 0.997 }),
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{
              id: "codex",
              name: "ChatGPT",
              agent: "codex",
              accounts: [
                { user: "a1@icloud.com", enabled: false },
                { user: "a2@icloud.com", enabled: false },
              ],
            }],
            enableAccount: async ({ user }) => { enabledUsers.push(user); },
          },
          notifyFn: async (_cfg, payload) => {
            sentPayloads.push(payload);
            return [{ channel: "dingtalk", ok: true }];
          },
        });
        const cdOut = await cdEng.runDueCooldownRechecks();
        expect(cdOut.length).toBe(2);
        expect(enabledUsers).toEqual(["a1@icloud.com", "a2@icloud.com"]);
        expect(sentPayloads.length).toBe(1);
        expect(sentPayloads[0].title).toBe("✅ 本轮 2 个账号已恢复并启用");
        expect(sentPayloads[0].batchItems.length).toBe(2);
        const rendered = buildNotificationContent(sentPayloads[0]);
        expect(rendered.markdown).toContain("a1@icloud.com");
        expect(rendered.markdown).toContain("a2@icloud.com");
        expect(rendered.markdown).toContain("已自动重新启用");
        expect(cdSs.state.events[0].notifyResults).toEqual([{ channel: "dingtalk", ok: true }]);
        cdEng.stop();
      } finally {
        fs.rmSync(cdDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.10.0: route drift guard, auth_invalid alerts/auto-disable, header presets, shared compare & retry-failed", async () => {
    const dir = makeTmpDir();
    try {
      // 1. Header preset & custom header validation / security filter
      const codexHdr = resolveRequestHeaders({ headerPreset: "codex-cli" });
      expect(codexHdr.error).toBeNull();
      expect(codexHdr.headers["User-Agent"]).toMatch(/^codex_cli_rs\//);
      expect(codexHdr.headers.originator).toBe("codex_cli_rs");

      const parsedLine = parseCustomHeaders("User-Agent: TestBot/1.0\nX-Title: Test\n# comment\n");
      expect(parsedLine.error).toBeNull();
      expect(parsedLine.headers).toEqual({ "User-Agent": "TestBot/1.0", "X-Title": "Test" });

      const parsedJson = parseCustomHeaders('{"HTTP-Referer":"https://example.com","X-Title":"Demo"}');
      expect(parsedJson.error).toBeNull();
      expect(parsedJson.headers["HTTP-Referer"]).toBe("https://example.com");

      expect(parseCustomHeaders("Authorization: Bearer secret").error).toContain("不允许");
      expect(parseCustomHeaders("X-Magpie-Account: hack").error).toContain("不允许");
      expect(parseCustomHeaders("Bad Line Without Colon").error).toContain("第 1 行");

      // 2. Route drift catches same-model cross-provider fallback (codex -> isadream)
      expect(checkProvenanceMismatch("codex/gpt-6.3-astra", "codex", "gpt-6.3-astra")).toBe(false);
      expect(checkProvenanceMismatch("codex/gpt-6.3-astra", "isadream", "gpt-6.3-astra")).toBe(true);
      expect(checkProvenanceMismatch("codex/gpt-6.3-astra", "codex", "gpt-5.6-luna")).toBe(true);
      expect(checkProvenanceMismatch("codex/gpt-6.3-astra", "", "isadream/gpt-6.3-astra")).toBe(true);

      // End-to-end ScopedGatewayProxy forwards client preset headers AND detects provider fallback drift
      const receivedHeaders = [];
      let upstreamProviderHeader = "codex";
      const fakeGateway = http.createServer((req, res) => {
        receivedHeaders.push(req.headers);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Magpie-Provider": upstreamProviderHeader,
          "X-Magpie-Model": "gpt-6.3-astra",
          "X-Magpie-Account": "alice@example.com",
        });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve));
      const fakeGwPort = fakeGateway.address().port;

      const det = new LocalFingerprintDetector({
        dataDir: dir,
        getConfig: () => ({ connection: { gatewayUrl: `http://127.0.0.1:${fakeGwPort}`, bankSource: dir }, bank: { autoCheck: false } }),
        loadDetectorImpl: async () => ({
          builtAt: "2026-12-29T00:00:00Z",
          analyze: () => ({
            decision: "scored",
            prediction: "gpt-5.6-luna",
            prediction_name: "GPT-5.6 Luna",
            results: [{ model: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", probability: 0.99, score: 4.1 }],
          }),
        }),
        generateChallengesImpl: (n = 3) =>
          Array.from({ length: n }, (_, i) => ({ id: `sh-${i + 1}`, expected_count: 300 + i, prompt: `Shared prompt #${i + 1}` })),
        requestSampleImpl: async (reqCfg, ch) => {
          const r = await fetch(`${reqCfg.baseUrl}/responses`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${reqCfg.apiKey}` },
            body: JSON.stringify({ model: reqCfg.model }),
          });
          await r.text();
          return {
            state: "complete",
            text: "1, 2, 3",
            raw_text: "1, 2, 3",
            count: ch.expected_count,
            expected_count: ch.expected_count,
            first_byte_ms: 120,
            response_model: "gpt-6.3-astra",
            response_id: `r-${ch.id}`,
            error: null,
          };
        },
      });
      det.lookupRouteProvenance = async () => {};
      det.getModelsAndAccounts = async () => ({ models: [{ id: "codex/gpt-6.3-astra", nativeEndpoints: ["responses"] }], accounts: [] });

      try {
        // First run: matching provider + codex-cli preset headers forwarded cleanly
        upstreamProviderHeader = "codex";
        const okJob = await det.runSingleDetection({
          model: "codex/gpt-6.3-astra",
          account: "alice@example.com",
          headerPreset: "codex-cli",
        });
        expect(okJob.state).toBe("completed");
        expect(okJob.headerPreset).toBe("codex-cli");
        expect(receivedHeaders[0]["user-agent"]).toMatch(/^codex_cli_rs\//);
        expect(receivedHeaders[0].originator).toBe("codex_cli_rs");
        expect(receivedHeaders[0]["x-magpie-account"]).toBe("alice@example.com");

        // Second run: Magpie fell back codex -> isadream with same bare model -> route_drift, NOT degraded!
        upstreamProviderHeader = "isadream";
        const driftJob = await det.runSingleDetection({ model: "codex/gpt-6.3-astra", account: "alice@example.com" });
        expect(driftJob.state).toBe("failed");
        const driftEval = evaluateFingerprintJob(driftJob, "codex/gpt-6.3-astra");
        expect(driftEval.verdict).toBe("route_drift");
        expect(driftEval.actualProvider).toBe("isadream");
        expect(driftEval.reason).toContain("isadream/gpt-6.3-astra");
      } finally {
        await det.close();
        await new Promise((resolve) => fakeGateway.close(resolve));
      }

      // 3. Auth invalid classifier + batched instant alerts + optional auto-disable honoring minActiveAccounts & skipped by cooldown recheck
      expect(isAuthCredentialError("HTTP 401: ChatGPT: Encountered invalidated oauth token (token_revoked)")).toBe(true);
      expect(isAuthCredentialError("invalid_api_key: Incorrect API key provided")).toBe(true);
      expect(isAuthCredentialError("HTTP 429: X-Magpie-Account: usage cap reached")).toBe(false);
      expect(isAuthCredentialError("检测超过设定时限")).toBe(false);

      const authDir = makeTmpDir();
      try {
        const acs = new ConfigStore(authDir);
        acs.save({
          schedule: { enabled: false, delayBetweenTargetsSec: 0 },
          fuse: { enabled: true, minActiveAccounts: 1, autoDisableAuthInvalid: true, durationHours: 0 },
          cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
          notifications: { notifyOnAuthInvalid: true, notifyOnError: false },
          targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
        });
        const ass = new StateStore(authDir);
        const disabledAuth = new Set();
        const authAlerts = [];
        const aEng = new GuardEngine({
          configStore: acs,
          stateStore: ass,
          fpClient: {
            handlesSampleRetries: true,
            checkHealth: async () => ({ ok: true }),
            runSingleDetection: async ({ account }) => {
              if (account === "drift@icloud.com") {
                return {
                  id: "job-drift",
                  createdAt: new Date().toISOString(),
                  finishedAt: new Date().toISOString(),
                  state: "failed",
                  results: [{
                    id: "t-drift",
                    state: "failed",
                    samples: [{ state: "complete", count: 300, expected_count: 300 }],
                    provenance: [{ provider: "isadream", model: "gpt-6.3-astra", mismatch: true }],
                    analysis: null,
                    error: "路由漂移：请求 codex/gpt-6.3-astra 实际路由至 isadream/gpt-6.3-astra，未纳入评分",
                  }],
                };
              }
              return {
                id: `job-auth-${account}`,
                createdAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
                state: "failed",
                results: [{
                  id: `t-${account}`,
                  state: "failed",
                  samples: [{ state: "failed", error: "HTTP 401: ChatGPT: Encountered invalidated oauth token (token_revoked)" }],
                  provenance: [{ mismatch: false }],
                  analysis: null,
                  error: null,
                }],
              };
            },
          },
          magpieClient: {
            getSubscriptionProviders: async () => [{
              id: "codex",
              name: "ChatGPT",
              agent: "codex",
              accounts: [
                { user: "dead1@icloud.com", enabled: !disabledAuth.has("dead1@icloud.com") },
                { user: "dead2@icloud.com", enabled: !disabledAuth.has("dead2@icloud.com") },
                { user: "drift@icloud.com", enabled: !disabledAuth.has("drift@icloud.com") },
              ],
            }],
            disableAccount: async ({ user }) => {
              disabledAuth.add(user);
            },
          },
          notifyFn: async (_cfg, payload) => {
            authAlerts.push(payload);
            return [{ channel: "dingtalk", ok: true }];
          },
        });

        const patrolSummary = await aEng.runPatrol({ trigger: "manual" });
        expect(patrolSummary.authInvalid).toBe(2);
        expect(patrolSummary.routeDrift).toBe(1);
        expect(patrolSummary.degraded).toBe(0);
        // Both dead1 & dead2 disabled while drift@icloud.com remains active (minActiveAccounts=1 satisfied)
        expect(disabledAuth.has("dead1@icloud.com")).toBe(true);
        expect(disabledAuth.has("dead2@icloud.com")).toBe(true);
        expect(disabledAuth.has("drift@icloud.com")).toBe(false);
        expect(aEng.pendingRechecks.size).toBe(0);

        // Single batched auth_invalid notification sent
        expect(authAlerts.length).toBe(1);
        expect(authAlerts[0].title).toBe("🔑 本轮 2 个账号掉线已停用");
        expect(authAlerts[0].batchItems.length).toBe(2);
        const authMd = buildNotificationContent(authAlerts[0]).markdown;
        expect(authMd).toContain("dead1@icloud.com");
        expect(authMd).toContain("dead2@icloud.com");

        // Cooldown recheck skips auth_invalid fused accounts (cannot auto-login via fingerprint probe)
        for (const rec of Object.values(ass.state.fusedAccounts)) {
          rec.fusedAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        }
        const cdSkipped = await aEng.runDueCooldownRechecks();
        expect(cdSkipped).toEqual([]);
        aEng.stop();
      } finally {
        fs.rmSync(authDir, { recursive: true, force: true });
      }

      // 4. Shared-challenge multi-target compare + retry-failed via HTTP server
      const cmpDir = makeTmpDir();
      try {
        const ccs = new ConfigStore(cmpDir);
        const css = new StateStore(cmpDir);
        const callLog = [];
        let failSecondOnce = true;

        const mockFp = {
          handlesSampleRetries: true,
          checkHealth: async () => ({ ok: true }),
          getBankStatus: () => ({ ready: true, builtAt: "2026-12-29T00:00:00Z", sdkVersion: SDK_VERSION, modelCount: 90 }),
          getModelsAndAccounts: async () => ({
            models: [
              { id: "codex/gpt-6.3-astra", provider: "codex" },
              { id: "isadream/gpt-6.3-astra", provider: "isadream" },
            ],
            accounts: [],
          }),
          generateSharedChallenges: (n = 3) =>
            Array.from({ length: n }, (_, i) => ({ id: `fixed-${i + 1}`, expected_count: 300 + i, prompt: `Fixed shared Q${i + 1}` })),
          runSingleDetection: async ({ model, account, headerPreset, challenges }) => {
            callLog.push({ model, account: account || "", headerPreset, challengeIds: (challenges || []).map((c) => c.id) });
            if (account === "acc2@icloud.com" && failSecondOnce) {
              failSecondOnce = false;
              throw new Error("Simulated transient 502 error");
            }
            const pred = model.startsWith("isadream/") ? "gpt-5.6-luna" : "gpt-6.3-astra";
            return {
              id: `fg-cmp-${callLog.length}`,
              createdAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              state: "completed",
              headerPreset,
              requestHeaders: headerPreset === "codex-cli" ? { "User-Agent": "codex_cli_rs/0.169.0" } : {},
              bank: { builtAt: "2026-12-29T00:00:00Z", sdk: SDK_VERSION },
              results: [{
                id: `t-${callLog.length}`,
                api: "responses",
                headerPreset,
                requestHeaders: headerPreset === "codex-cli" ? { "User-Agent": "codex_cli_rs/0.169.0" } : {},
                state: "completed",
                challenges: challenges || [],
                samples: (challenges || []).map((c) => ({
                  state: "complete",
                  prompt: c.prompt,
                  raw_text: "10, 20, 30",
                  text: "10, 20, 30",
                  count: c.expected_count,
                  expected_count: c.expected_count,
                  first_byte_ms: 150,
                  response_model: pred,
                })),
                provenance: [{ provider: model.split("/")[0], model: "gpt-6.3-astra", mismatch: false }],
                analysis: {
                  decision: "scored",
                  prediction: pred,
                  prediction_name: pred,
                  results: [{ model: pred, display_name: pred, probability: 0.992, score: 4.5 }],
                },
                error: null,
              }],
            };
          },
        };

        const cEng = new GuardEngine({
          configStore: ccs,
          stateStore: css,
          fpClient: mockFp,
          magpieClient: { checkHealth: async () => ({ ok: true }), getSubscriptionProviders: async () => [] },
          notifyFn: async () => [],
        });
        const cSrv = await startGuardServer({
          port: 0,
          configStore: ccs,
          stateStore: css,
          fpClient: mockFp,
          magpieClient: cEng.magpieClient,
          engine: cEng,
        });

        try {
          const auth = { Authorization: `Bearer ${cSrv.token}`, "Content-Type": "application/json" };
          // Reject forbidden custom headers via PUT /api/config
          const badHdr = await fetch(`http://127.0.0.1:${cSrv.port}/api/config`, {
            method: "PUT",
            headers: auth,
            body: JSON.stringify({ detection: { headerPreset: "custom", customHeaders: "Authorization: Bearer leak" } }),
          });
          expect(badHdr.status).toBe(400);

          // Start 3-target shared-challenge compare via POST /api/probe
          const cmpRes = await fetch(`http://127.0.0.1:${cSrv.port}/api/probe`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({
              targets: [
                { model: "codex/gpt-6.3-astra", account: "acc1@icloud.com" },
                { model: "codex/gpt-6.3-astra", account: "acc2@icloud.com" },
                { model: "isadream/gpt-6.3-astra", account: "" },
              ],
              api: "responses",
              headerPreset: "codex-cli",
            }),
          });
          expect(cmpRes.status).toBe(202);
          await cEng.queue;

          expect(callLog.length).toBe(3);
          // All 3 targets received the EXACT same 3 shared challenge IDs & header preset
          expect(callLog.every((c) => JSON.stringify(c.challengeIds) === JSON.stringify(["fixed-1", "fixed-2", "fixed-3"]))).toBe(true);
          expect(callLog.every((c) => c.headerPreset === "codex-cli")).toBe(true);

          const batch = css.state.probeHistory[0];
          expect(batch.kind).toBe("compare");
          expect(batch.items.length).toBe(3);
          expect(batch.items[0].verdict).toBe("ok");
          expect(batch.items[1].verdict).toBe("error");
          expect(batch.items[2].verdict).toBe("degraded");

          // Verify saved detail for item 0 carries headerPreset & requestHeaders for JSON evidence export
          const detailRes = await fetch(`http://127.0.0.1:${cSrv.port}/api/jobs/${encodeURIComponent(batch.items[0].id)}`, { headers: auth });
          expect(detailRes.status).toBe(200);
          const detailBody = await detailRes.json();
          expect(detailBody.job.headerPreset).toBe("codex-cli");
          expect(detailBody.job.requestHeaders["User-Agent"]).toBe("codex_cli_rs/0.169.0");
          expect(detailBody.job.actualProvider).toBe("codex");

          // Retry ONLY the 1 failed target using the exact same sharedChallenges
          const retryRes = await fetch(`http://127.0.0.1:${cSrv.port}/api/probe/retry-failed`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ batchId: batch.id }),
          });
          expect(retryRes.status).toBe(202);
          await cEng.queue;

          expect(callLog.length).toBe(4);
          expect(callLog[3].account).toBe("acc2@icloud.com");
          expect(callLog[3].challengeIds).toEqual(["fixed-1", "fixed-2", "fixed-3"]);
          const updatedBatch = css.state.probeHistory[0];
          expect(updatedBatch.items[0].verdict).toBe("ok");
          expect(updatedBatch.items[1].verdict).toBe("ok");
          expect(updatedBatch.items[2].verdict).toBe("degraded");
        } finally {
          cEng.stop();
          await cSrv.close();
        }
      } finally {
        fs.rmSync(cmpDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.10.3: confirmed degraded (protected last account) & auth_invalid rest on cooldown cadence, never re-enter suspect/spam alerts, auto-fuse when pool replenishes, and notify on recovery", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      const ss = new StateStore(dir);
      cs.save({
        enabled: true,
        schedule: { enabled: true, intervalMinutes: 120, delayBetweenTargetsSec: 0, onlyWorkHours: false, workDaysOnly: false },
        recheck: { enabled: true, delayMinutes: 3 },
        fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0, alertCooldownMinutes: 60 },
        cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
        detection: { retryOnError: 0 },
        notifications: { notifyOnDegraded: true, notifyOnAuthInvalid: true, notifyOnSuspect: false },
        targets: [
          {
            id: "r-codex",
            enabled: true,
            provider: "codex",
            model: "codex/gpt-6.3-astra",
            accountScope: "all_enabled",
            accounts: [],
            allowedPredictions: [],
          },
        ],
      });

      const accounts = [{ user: "last@icloud.com", enabled: true }];
      const alerts = [];
      const disabled = [];
      let mode = "degraded";
      let probeCalls = 0;

      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: {
          checkHealth: async () => ({ ok: true }),
          runSingleDetection: async ({ account }) => {
            probeCalls++;
            if (mode === "ok") return makeJob({ id: `j-ok-${probeCalls}`, prediction: "gpt-6.3-astra", probability: 0.99 });
            if (mode === "error") return makeJob({ id: `j-err-${probeCalls}`, state: "failed", targetState: "failed" });
            if (mode === "auth") {
              return {
                id: `j-auth-${probeCalls}`,
                state: "failed",
                results: [
                  {
                    state: "failed",
                    samples: [{ state: "failed", error: "HTTP 401: ChatGPT: Encountered invalidated oauth token for user (token_revoked)" }],
                    provenance: [{ mismatch: false }],
                    analysis: null,
                    error: null,
                  },
                ],
              };
            }
            return makeJob({ id: `j-deg-${probeCalls}-${account}`, prediction: "gpt-5.6-luna", probability: 0.999 });
          },
        },
        magpieClient: {
          getSubscriptionProviders: async () => [
            { id: "codex", name: "ChatGPT", agent: "codex", accounts: accounts.map((a) => ({ ...a })) },
          ],
          disableAccount: async ({ user }) => {
            disabled.push(user);
            const found = accounts.find((a) => a.user === user);
            if (found) found.enabled = false;
          },
        },
        notifyFn: async (_cfg, ev) => {
          alerts.push(ev);
          return [{ channel: "mock", ok: true }];
        },
      });

      try {
        const key = "codex::last@icloud.com::codex/gpt-6.3-astra";
        // 1. Seed initial confirmed degraded (protected_last_account) via recheck completion
        const item = {
          rule: cs.get().targets[0],
          provider: "codex",
          providerName: "ChatGPT",
          agent: "codex",
          account: "last@icloud.com",
          accountEnabled: true,
          activePoolCount: 1,
          model: "codex/gpt-6.3-astra",
        };
        const rConfirm = await eng.executeCheck(item, { phase: "recheck", trigger: "recheck" });
        expect(rConfirm.status).toBe("degraded");
        expect(rConfirm.fuseResult.action).toBe("protected_last_account");
        expect(alerts.length).toBe(1);
        expect(alerts[0].title).toBe("🚨 账号降智（保底未停）");
        expect(probeCalls).toBe(1);

        // 2. Next scheduled patrol within 12h cooldown -> SKIPPED completely (0 probes, 0 alerts, 0 rechecks!)
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const sSkip = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(sSkip.total).toBe(0);
        expect(sSkip.skippedResting).toBe(1);
        expect(probeCalls).toBe(1);
        expect(alerts.length).toBe(1);
        expect(eng.pendingRechecks.size).toBe(0);

        // 3. After 12h cooldown elapses, scheduled patrol runs 1 low-frequency check -> still degraded -> NO 3m recheck, NO duplicate alert!
        ss.state.accountStates[key].lastCheckedAt = new Date(Date.now() - 13 * 3600 * 1000).toISOString();
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const sDue = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(sDue.total).toBe(1);
        expect(sDue.degraded).toBe(1);
        expect(sDue.suspect).toBe(0);
        expect(probeCalls).toBe(2);
        expect(eng.pendingRechecks.size).toBe(0);
        expect(alerts.length).toBe(1); // still silent!
        expect(ss.state.events[0].type).toBe("degraded_still_degraded");
        expect(ss.state.events[0].level).toBe("info");

        // 4. Transient error on already-degraded enabled account preserves degraded status (does not clobber to error)
        mode = "error";
        const rErr = await eng.runSingleCheckNow({
          provider: "codex",
          account: "last@icloud.com",
          model: "codex/gpt-6.3-astra",
          skipHealthCheck: true,
        });
        expect(rErr.status).toBe("error");
        expect(ss.state.accountStates[key].status).toBe("degraded");
        expect(ss.state.accountStates[key].lastCheckError).toBeTruthy();

        // 5. Recovery check (ok) on degraded enabled account -> transitions to healthy and sends recovery alert!
        mode = "ok";
        ss.state.accountStates[key].lastCheckedAt = new Date(Date.now() - 13 * 3600 * 1000).toISOString();
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const sRec = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(sRec.ok).toBe(1);
        expect(ss.state.accountStates[key].status).toBe("healthy");
        expect(ss.state.events[0].type).toBe("degraded_recovered");
        expect(alerts.length).toBe(2);
        expect(alerts[1].title).toBe("✅ 降智账号已恢复");

        // 6. Pool replenished scenario: degraded protected_last_account gets a new healthy peer -> scheduled patrol does NOT wait 12h, runs 1 check & fuses it!
        mode = "degraded";
        await eng.executeCheck(item, { phase: "recheck", trigger: "recheck" });
        expect(ss.state.accountStates[key].status).toBe("degraded");
        expect(ss.state.accountStates[key].lastFuseAction).toBe("protected_last_account");
        const alertsBeforeReplenish = alerts.length;

        accounts.push({ user: "fresh@icloud.com", enabled: true });
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        // Make fresh@icloud.com return ok while last@icloud.com remains degraded
        const origDetect = eng.fpClient.runSingleDetection;
        eng.fpClient.runSingleDetection = async ({ account }) => {
          probeCalls++;
          if (account === "fresh@icloud.com") return makeJob({ id: `j-fresh-${probeCalls}`, prediction: "gpt-6.3-astra", probability: 0.99 });
          return makeJob({ id: `j-last-${probeCalls}`, prediction: "gpt-5.6-luna", probability: 0.999 });
        };
        const sReplenish = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        eng.fpClient.runSingleDetection = origDetect;
        expect(sReplenish.total).toBe(2);
        expect(sReplenish.skippedResting).toBe(0);
        expect(disabled).toContain("last@icloud.com");
        expect(alerts.length).toBe(alertsBeforeReplenish + 1);
        expect(alerts[alerts.length - 1].title).toBe("🚨 账号降智已熔断");

        // 7. auth_invalid enabled account -> skipped on scheduled patrol, silent on repeated manual check
        mode = "auth";
        const rAuth1 = await eng.runSingleCheckNow({
          provider: "codex",
          account: "fresh@icloud.com",
          model: "codex/gpt-6.3-astra",
          skipHealthCheck: true,
        });
        expect(rAuth1.status).toBe("auth_invalid");
        const alertsAfterAuth1 = alerts.length;
        const probesBeforeAuthSched = probeCalls;
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const sAuthSkip = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(sAuthSkip.total).toBe(0);
        expect(sAuthSkip.skippedResting).toBe(1);
        expect(probeCalls).toBe(probesBeforeAuthSched);

        // Manual check while still auth_invalid runs but stays silent (no duplicate alert)
        const sAuthManual = await eng.runPatrol({ trigger: "manual", skipHealthCheck: true });
        expect(sAuthManual.authInvalid).toBe(1);
        expect(alerts.length).toBe(alertsAfterAuth1);
      } finally {
        eng.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.10.4: auth_invalid accounts auto-verify and recover once Magpie reports refreshed login (`seen`)", async () => {
    const dir = makeTmpDir();
    try {
      const cs = new ConfigStore(dir);
      const ss = new StateStore(dir);
      cs.save({
        enabled: true,
        schedule: { enabled: true, intervalMinutes: 120, delayBetweenTargetsSec: 0, onlyWorkHours: false, workDaysOnly: false },
        recheck: { enabled: true, delayMinutes: 3 },
        fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0, alertCooldownMinutes: 60, autoDisableAuthInvalid: true },
        cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
        detection: { retryOnError: 0 },
        notifications: { notifyOnDegraded: true, notifyOnAuthInvalid: true },
        targets: [
          {
            id: "r-codex",
            enabled: true,
            provider: "codex",
            model: "codex/gpt-6.3-astra",
            accountScope: "all_enabled",
            accounts: [],
            allowedPredictions: [],
          },
        ],
      });

      const accounts = [
        { user: "relog-disabled@icloud.com", enabled: true, seen: "2026-12-28T01:00:00Z" },
        { user: "relog-active@icloud.com", enabled: true, seen: "2026-12-28T01:00:00Z" },
      ];
      const alerts = [];
      const enabledCalls = [];
      let probeCalls = 0;
      const modeByAcc = {
        "relog-disabled@icloud.com": "auth",
        "relog-active@icloud.com": "auth",
      };

      const eng = new GuardEngine({
        configStore: cs,
        stateStore: ss,
        fpClient: {
          checkHealth: async () => ({ ok: true }),
          runSingleDetection: async ({ account }) => {
            probeCalls++;
            if (modeByAcc[account] === "ok") {
              return makeJob({ id: `j-ok-${probeCalls}`, prediction: "gpt-6.3-astra", probability: 0.99 });
            }
            return {
              id: `j-auth-${probeCalls}`,
              state: "failed",
              results: [
                {
                  state: "failed",
                  samples: [{ state: "failed", error: "HTTP 401: ChatGPT: Encountered invalidated oauth token (token_revoked)" }],
                  provenance: [{ mismatch: false }],
                  analysis: null,
                  error: null,
                },
              ],
            };
          },
        },
        magpieClient: {
          getSubscriptionProviders: async () => [
            { id: "codex", name: "ChatGPT", agent: "codex", accounts: accounts.map((a) => ({ ...a })) },
          ],
          disableAccount: async ({ user }) => {
            const a = accounts.find((x) => x.user === user);
            if (a) a.enabled = false;
          },
          enableAccount: async ({ user }) => {
            enabledCalls.push(user);
            const a = accounts.find((x) => x.user === user);
            if (a) a.enabled = true;
          },
        },
        notifyFn: async (_cfg, ev) => {
          alerts.push(ev);
          return [{ channel: "mock", ok: true }];
        },
      });

      try {
        // 1. Both hit 401: first gets disabled, second stays enabled (minActiveAccounts=1 floor)
        const s1 = await eng.runPatrol({ trigger: "manual", skipHealthCheck: true });
        expect(s1.authInvalid).toBe(2);
        expect(accounts[0].enabled).toBe(false);
        expect(accounts[1].enabled).toBe(true);
        const disabledKey = "codex::relog-disabled@icloud.com::codex/gpt-6.3-astra";
        const activeKey = "codex::relog-active@icloud.com::codex/gpt-6.3-astra";
        expect(ss.state.accountStates[disabledKey].authInvalidSeenAt).toBe("2026-12-28T01:00:00Z");
        expect(ss.state.accountStates[activeKey].authInvalidSeenAt).toBe("2026-12-28T01:00:00Z");

        // 2. While `seen` is unchanged: both scheduled patrol and cooldown tick skip completely (0 probes!)
        const probesAfter1 = probeCalls;
        ss.state.lastPatrolAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const sSkip = await eng.runPatrol({ trigger: "schedule", skipHealthCheck: true });
        expect(sSkip.total).toBe(0);
        expect(sSkip.skippedResting).toBe(1);
        const cdSkip = await eng.runDueCooldownRechecks();
        expect(cdSkip).toEqual([]);
        expect(probeCalls).toBe(probesAfter1);

        // 3. User re-logs in `relog-active@icloud.com` in Magpie (`seen` advances), but token STILL returns 401 -> single check, updates authInvalidSeenAt, NO loop & NO duplicate alert!
        const alertsBeforeRelogFail = alerts.length;
        accounts[1].seen = "2026-12-31T04:00:00Z";
        await eng.runDueCooldownRechecks();
        await eng.queue;
        expect(probeCalls).toBe(probesAfter1 + 1);
        expect(ss.state.accountStates[activeKey].status).toBe("auth_invalid");
        expect(ss.state.accountStates[activeKey].authInvalidSeenAt).toBe("2026-12-31T04:00:00Z");
        expect(alerts.length).toBe(alertsBeforeRelogFail);
        // Second tick with same seen does NOT loop!
        await eng.runDueCooldownRechecks();
        await eng.queue;
        expect(probeCalls).toBe(probesAfter1 + 1);

        // 4. User successfully re-logs in BOTH accounts in Magpie (`seen` advances again, tokens now valid) -> BOTH auto-verify and recover with ZERO manual clicks!
        modeByAcc["relog-disabled@icloud.com"] = "ok";
        modeByAcc["relog-active@icloud.com"] = "ok";
        accounts[0].seen = "2026-12-31T04:15:00Z";
        accounts[1].seen = "2026-12-31T04:15:00Z";

        const cdRes = await eng.runDueCooldownRechecks();
        await eng.queue;
        expect(cdRes.length).toBe(1);
        expect(cdRes[0].status).toBe("recovered");
        expect(cdRes[0].restored).toBe(true);
        expect(enabledCalls).toContain("relog-disabled@icloud.com");
        expect(accounts[0].enabled).toBe(true);
        expect(ss.state.accountStates[disabledKey].status).toBe("healthy");
        expect(ss.state.accountStates[disabledKey].authInvalidSeenAt).toBeNull();
        expect(ss.state.accountStates[activeKey].status).toBe("healthy");
        expect(ss.state.accountStates[activeKey].authInvalidSeenAt).toBeNull();
        expect(alerts.some((a) => a.title === "✅ 账号重登已恢复")).toBe(true);
        expect(alerts.some((a) => a.title === "✅ 账号已恢复并启用")).toBe(true);
      } finally {
        eng.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.10.5: honest gateway health, route_drift short-circuit, auth_invalid preservation, relogin retry after outage, rule-delete recheck prune, and webhook header validation", async () => {
    const dir = makeTmpDir();
    try {
      // 1. Webhook custom header CRLF / invalid name validation
      expect(validateConfigPatch({ notifications: { webhook: { headersJson: '{"Bad Header":"v"}' } } })).toContain("名称无效");
      expect(validateConfigPatch({ notifications: { webhook: { headersJson: '{"X-Test":"a\\r\\nb"}' } } })).toContain("换行符");
      expect(validateConfigPatch({ notifications: { webhook: { headersJson: '{"X-Test":"ok"}' } } })).toBeNull();

      // 2. getHealthAndCatalog reports ok:false when gateway goes offline AFTER cache was warm (while retaining cached models)
      let gatewayUp = true;
      const detHealth = new LocalFingerprintDetector({
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:20801", bankSource: dir }, bank: { autoCheck: false } }),
        dataDir: dir,
        fetchImpl: async (url) => {
          if (!gatewayUp) throw new Error("ECONNREFUSED");
          if (String(url).includes("/v1/models")) {
            return new Response(JSON.stringify({ data: [{ id: "codex/gpt-6.3-astra", display_name: "GPT-6.3 Astra" }] }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        },
      });
      const firstBundle = await detHealth.getHealthAndCatalog();
      expect(firstBundle.health.ok).toBe(true);
      expect(firstBundle.catalog.models.length).toBe(1);
      gatewayUp = false;
      const downBundle = await detHealth.getHealthAndCatalog();
      expect(downBundle.health.ok).toBe(false);
      expect(downBundle.catalog.models.length).toBe(1); // dropdowns preserved, health is truthful!
      await detHealth.close();

      // 3. runSingleDetection short-circuits remaining samples on first route_drift (1 upstream call instead of 3!)
      let driftSampleCalls = 0;
      const detDrift = new LocalFingerprintDetector({
        getConfig: () => ({ connection: { gatewayUrl: "http://127.0.0.1:20801", bankSource: dir }, bank: { autoCheck: false } }),
        dataDir: dir,
        loadDetectorImpl: async () => ({ builtAt: "2026-12-31", analyze: () => ({ decision: "scored", prediction: "gpt-6.3-astra", results: [] }) }),
        generateChallengesImpl: () => [
          { id: "c1", prompt: "p1", expected_count: 10 },
          { id: "c2", prompt: "p2", expected_count: 10 },
          { id: "c3", prompt: "p3", expected_count: 10 },
        ],
        fetchImpl: async (url) => {
          if (String(url).includes("/v1/responses")) {
            driftSampleCalls++;
            return new Response("data: {}\n\n", {
              status: 200,
              headers: { "Content-Type": "text/event-stream", "x-magpie-provider": "isadream", "x-magpie-model": "gpt-6.3-astra" },
            });
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        },
        requestSampleImpl: async (opts, ch) => {
          await fetch(`${opts.baseUrl}/responses`, {
            method: "POST",
            headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: opts.model, input: ch.prompt }),
          });
          return { state: "complete", text: "1 2 3", raw_text: "1 2 3", count: 10, expected_count: 10, response_model: "gpt-6.3-astra" };
        },
      });
      const driftJob = await detDrift.runSingleDetection({ model: "codex/gpt-6.3-astra", api: "responses", sampleParallel: 1 });
      expect(driftSampleCalls).toBe(1);
      expect(evaluateFingerprintJob(driftJob, "codex/gpt-6.3-astra").verdict).toBe("route_drift");
      await detDrift.close();

      // 4. Transient error preserves auth_invalid, relogin retry recovers after transient gateway outage, and rule removal prunes pending rechecks
      const eDir = makeTmpDir();
      try {
        const cs = new ConfigStore(eDir);
        const ss = new StateStore(eDir);
        cs.save({
          enabled: true,
          recheck: { enabled: true, delayMinutes: 3 },
          detection: { retryOnError: 0 },
          targets: [
            { id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled", accounts: [], allowedPredictions: [] },
          ],
        });
        let fpOk = false;
        let checkMode = "error";
        const subs = [{ id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "u1@icloud.com", enabled: true, seen: "2026-12-31T05:00:00Z" }] }];
        const eng = new GuardEngine({
          configStore: cs,
          stateStore: ss,
          fpClient: {
            checkHealth: async () => ({ ok: fpOk }),
            runSingleDetection: async () =>
              checkMode === "ok"
                ? makeJob({ id: "j-relog-ok", prediction: "gpt-6.3-astra", probability: 0.99 })
                : makeJob({ id: "j-relog-err", state: "failed", targetState: "failed" }),
          },
          magpieClient: { getSubscriptionProviders: async () => subs },
          notifyFn: async () => [{ channel: "mock", ok: true }],
        });
        try {
          const sk = "codex::u1@icloud.com::codex/gpt-6.3-astra";
          ss.state.accountStates[sk] = {
            provider: "codex",
            account: "u1@icloud.com",
            model: "codex/gpt-6.3-astra",
            status: "auth_invalid",
            authInvalidSeenAt: "2026-12-28T01:00:00Z",
            lastCheckedAt: "2026-12-30T01:00:00Z",
          };
          // Gateway offline during first reconcile -> must NOT permanently lock out reloginCheckedSeen!
          eng.reconcileFusedAccounts(subs);
          await eng.queue;
          expect(ss.state.accountStates[sk].status).toBe("auth_invalid");

          // Gateway comes back, first attempt returns transient error -> preserves auth_invalid AND unlocks retry!
          fpOk = true;
          eng.reconcileFusedAccounts(subs);
          await eng.queue;
          expect(ss.state.accountStates[sk].status).toBe("auth_invalid");

          // Next reconcile with working upstream -> auto-verifies and recovers to healthy!
          checkMode = "ok";
          eng.reconcileFusedAccounts(subs);
          await eng.queue;
          expect(ss.state.accountStates[sk].status).toBe("healthy");

          // Pending recheck is pruned when its rule is removed
          eng.scheduleRecheck(
            { provider: "codex", providerName: "ChatGPT", agent: "codex", account: "u1@icloud.com", model: "codex/gpt-6.3-astra" },
            { prediction: "gpt-5.6-luna", probability: 0.99 },
          );
          expect(eng.pendingRechecks.size).toBe(1);
          eng.pruneRechecksForRemovedRules([]);
          expect(eng.pendingRechecks.size).toBe(0);
        } finally {
          eng.stop();
        }
      } finally {
        fs.rmSync(eDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v0.10.6: quota-exhausted account preserves degraded/auth_invalid/healthy fingerprint status in badge", async () => {
    const utilsSrc = fs.readFileSync(path.resolve(import.meta.dir, "..", "ui", "utils.js"), "utf8");
    const appSrc = fs.readFileSync(path.resolve(import.meta.dir, "..", "ui", "app.js"), "utf8");

    const win = { guardI18n: { isEn: () => false } };
    new Function("window", utilsSrc)(win);
    const { esc, fmtPct, isAccountQuotaExhausted } = win.guardUtils;

    const startIdx = appSrc.indexOf("function resolveSubscriptionPresentation(");
    expect(startIdx).toBeGreaterThan(-1);
    let depth = 0;
    let bodyStart = appSrc.indexOf("{", startIdx);
    let endIdx = bodyStart;
    for (let i = bodyStart; i < appSrc.length; i++) {
      if (appSrc[i] === "{") depth++;
      else if (appSrc[i] === "}") {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    const fnSrc = appSrc.slice(startIdx, endIdx);
    const resolveSubscriptionPresentation = new Function(
      "esc",
      "fmtPct",
      "isAccountQuotaExhausted",
      "tr",
      "tx",
      "maskText",
      `${fnSrc}; return resolveSubscriptionPresentation;`,
    )(esc, fmtPct, isAccountQuotaExhausted, (zh) => zh, (s) => s, (s) => s);

    const quotaZeroAcc = {
      enabled: true,
      quotas: [{ name: "5 hours", remaining: 0, resetsAt: new Date(Date.now() + 3600 * 1000).toISOString() }],
    };

    // 1. Degraded (protected_last_account) + quota 0% MUST show degraded model + red badge + quota exhausted
    const degRes = resolveSubscriptionPresentation(
      quotaZeroAcc,
      {
        status: "degraded",
        lastPrediction: "gpt-5.6-luna",
        lastProbability: 0.9998,
        lastFuseAction: "protected_last_account",
        lastFuseSummary: "保底保护跳过停用",
      },
      null,
    );
    expect(degRes.category).toBe("issues");
    expect(degRes.badge).toContain("badge bad");
    expect(degRes.badge).toContain("保底未停");
    expect(degRes.badge).toContain("gpt-5.6-luna");
    expect(degRes.badge).toContain("额度耗尽");

    // 2. Auth invalid + quota 0% MUST show auth_invalid + red badge + quota exhausted
    const authRes = resolveSubscriptionPresentation(quotaZeroAcc, { status: "auth_invalid" }, null);
    expect(authRes.category).toBe("issues");
    expect(authRes.badge).toContain("badge bad");
    expect(authRes.badge).toContain("凭证失效");
    expect(authRes.badge).toContain("额度耗尽");

    // 3. Healthy + quota 0% shows quota exhausted alongside verified healthy model
    const okRes = resolveSubscriptionPresentation(
      quotaZeroAcc,
      { status: "healthy", lastPrediction: "gpt-6.3-astra", lastProbability: 0.998 },
      null,
    );
    expect(okRes.category).toBe("issues");
    expect(okRes.badge).toContain("badge warn");
    expect(okRes.badge).toContain("额度耗尽");
    expect(okRes.badge).toContain("gpt-6.3-astra");

    // 4. Unchecked + quota 0% keeps "额度耗尽 · 待重置"
    const pendingRes = resolveSubscriptionPresentation(quotaZeroAcc, null, null);
    expect(pendingRes.category).toBe("issues");
    expect(pendingRes.badge).toContain("额度耗尽 · 待重置");
  });
});
