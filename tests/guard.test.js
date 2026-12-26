import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore, MASKED_PLACEHOLDER, sanitizeConfigForUI } from "../src/config.js";
import { GuardEngine, evaluateFingerprintJob, isWithinScheduleWindow } from "../src/engine.js";
import { FingerprintPluginClient } from "../src/fingerprint-client.js";
import { MagpieClient } from "../src/magpie-client.js";
import { buildNotificationContent, dispatchNotifications, signDingTalk, signFeishu, signWebhookBody } from "../src/notifier.js";
import { startGuardServer } from "../src/server.js";
import { analyzeUsageTail } from "../src/speed-watch.js";
import { StateStore } from "../src/storage.js";

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-guard-test-"));
}

function makeJob({ id = "job-1", state = "completed", targetState = "completed", decision = "scored", prediction = "gpt-6.3-astra", predictionName, probability = 0.95 }) {
  return {
    id,
    createdAt: new Date().toISOString(),
    state,
    results: [
      {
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
      },
    ],
  };
}

describe("evaluateFingerprintJob", () => {
  test("matches expected model cleanly", () => {
    const ev = evaluateFingerprintJob(makeJob({ prediction: "gpt-6.3-astra", probability: 0.92 }), "codex/gpt-6.3-astra", {
      confidenceThreshold: 70,
    });
    expect(ev.verdict).toBe("ok");
  });

  test("matches combined display_name alias", () => {
    const ev = evaluateFingerprintJob(
      makeJob({ prediction: "gpt-6-astra", predictionName: "gpt-6-astra/6.1-sol", probability: 0.91 }),
      "codex/gpt-6.1-sol",
      { confidenceThreshold: 70 },
    );
    expect(ev.verdict).toBe("ok");
  });

  test("flags degraded when prediction differs and probability >= 70%", () => {
    const ev = evaluateFingerprintJob(makeJob({ prediction: "gpt-5.6-luna", probability: 0.72 }), "codex/gpt-6.3-astra", {
      confidenceThreshold: 70,
    });
    expect(ev.verdict).toBe("degraded");
    expect(ev.prediction).toBe("gpt-5.6-luna");
  });

  test("returns uncertain when probability is below 70% threshold", () => {
    const ev = evaluateFingerprintJob(makeJob({ prediction: "gpt-5.6-luna", probability: 0.69 }), "codex/gpt-6.3-astra", {
      confidenceThreshold: 70,
    });
    expect(ev.verdict).toBe("uncertain");
  });

  test("respects allowedPredictions whitelist", () => {
    const ev = evaluateFingerprintJob(makeJob({ prediction: "gpt-6.3-astra-preview", probability: 0.95 }), "codex/gpt-6.3-astra", {
      confidenceThreshold: 70,
      allowedPredictions: ["gpt-6.3-astra-preview"],
    });
    expect(ev.verdict).toBe("ok");
  });

  test("returns error on incomplete job with detailed sample errors and partial prediction", () => {
    const partialJob = {
      id: "job-part",
      state: "failed",
      results: [
        {
          id: "t1",
          state: "failed",
          samples: [
            { state: "complete", count: 300, expected_count: 300, error: null },
            { state: "complete", count: 298, expected_count: 298, error: null },
            { state: "failed", count: 0, expected_count: 304, error: "Upstream error: Our servers are currently overloaded." },
          ],
          provenance: [{ mismatch: false }],
          analysis: { decision: "partial", prediction: "gpt-5.6-luna", prediction_name: "gpt-5.6-luna", results: [] },
        },
      ],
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
      recheck: { enabled: true, delayMinutes: 0.1 }, // ~6s (overridden in test via manual execution)
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      detection: { confidenceThreshold: 70, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);

    let callCount = 0;
    const fpClient = {
      async runSingleDetection() {
        callCount++;
        return callCount === 1
          ? makeJob({ id: "j1", prediction: "gpt-5.6-luna", probability: 0.88 })
          : makeJob({ id: "j2", prediction: "gpt-6.3-astra", probability: 0.94 });
      },
      async cleanupHistory() {
        return { deleted: 0, total: 2 };
      },
    };

    const disabledCalls = [];
    const magpieClient = {
      async getSubscriptionProviders() {
        return [
          {
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            chosenModels: ["gpt-6.3-astra"],
            accounts: [
              { user: "a@example.com", enabled: true },
              { user: "b@example.com", enabled: true },
            ],
          },
        ];
      },
      async disableAccount(args) {
        disabledCalls.push(args);
      },
    };

    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient,
      magpieClient,
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    // Primary check -> suspect
    const r1 = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "a@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "primary", trigger: "manual" },
    );
    expect(r1.status).toBe("suspect");
    expect(disabledCalls.length).toBe(0);
    expect(alerts.length).toBe(0);

    // Clear timer and execute recheck phase directly
    engine.stop();
    const r2 = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "a@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "recheck", trigger: "recheck", firstCheck: r1.evaluation },
    );
    expect(r2.status).toBe("ok");
    expect(disabledCalls.length).toBe(0);
    expect(stateStore.state.accountStates["codex::a@example.com::codex/gpt-6.3-astra"].status).toBe("healthy");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("confirmed degraded fuses account when enough healthy accounts remain", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: true, delayMinutes: 3 },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      detection: { confidenceThreshold: 70, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);

    const fpClient = {
      async runSingleDetection() {
        return makeJob({ id: "j-bad", prediction: "gpt-5.6-luna", probability: 0.99 });
      },
      async cleanupHistory() {
        return { deleted: 0, total: 1 };
      },
    };
    const disabledCalls = [];
    const magpieClient = {
      async getSubscriptionProviders() {
        return [
          {
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            chosenModels: ["gpt-6.3-astra"],
            accounts: [
              { user: "bad@example.com", enabled: true },
              { user: "good@example.com", enabled: true },
            ],
          },
        ];
      },
      async disableAccount(args) {
        disabledCalls.push(args);
      },
    };
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient,
      magpieClient,
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const res = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "bad@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "recheck", trigger: "recheck", firstCheck: { prediction: "gpt-5.6-luna", probability: 0.98, at: new Date().toISOString() } },
    );
    expect(res.status).toBe("degraded");
    expect(res.fuseResult.action).toBe("fused");
    expect(disabledCalls).toEqual([{ agent: "codex", user: "bad@example.com", hours: 0 }]);
    expect(alerts.length).toBe(1);
    expect(alerts[0].title).toContain("自动熔断");
    expect(stateStore.state.fusedAccounts["codex::bad@example.com"]).toBeTruthy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("protects last active account from auto-fuse and still sends alert", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: false },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      detection: { confidenceThreshold: 70, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);

    const fpClient = {
      async runSingleDetection() {
        return makeJob({ id: "j-last", prediction: "gpt-5.6-luna", probability: 0.99 });
      },
    };
    const disabledCalls = [];
    const magpieClient = {
      async getSubscriptionProviders() {
        return [
          {
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            chosenModels: ["gpt-6.3-astra"],
            accounts: [
              { user: "only@example.com", enabled: true },
              { user: "paused@example.com", enabled: false },
            ],
          },
        ];
      },
      async disableAccount(args) {
        disabledCalls.push(args);
      },
    };
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient,
      magpieClient,
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const res = await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "only@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "primary", trigger: "schedule" },
    );
    expect(res.status).toBe("degraded");
    expect(res.fuseResult.action).toBe("protected_last_account");
    expect(disabledCalls.length).toBe(0);
    expect(alerts.length).toBe(1);
    expect(alerts[0].fuseSummary).toContain("保底保护");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("skips patrol gracefully without fusing or spamming logs when fingerprint plugin is absent", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    const fpClient = {
      checkHealth: async () => ({ ok: false, error: "Connection refused" }),
      runSingleDetection: async () => {
        throw new Error("should not be called");
      },
    };
    const magpieClient = { getSubscriptionProviders: async () => [] };
    const engine = new GuardEngine({ configStore, stateStore, fpClient, magpieClient });

    const s1 = await engine.runPatrol({ trigger: "schedule" });
    const s2 = await engine.runPatrol({ trigger: "schedule" });
    expect(s1.skipped).toBe("fingerprint_unavailable");
    expect(s2.skipped).toBe("fingerprint_unavailable");
    // 连续跳过只记录 1 条防呆事件，不重复刷屏
    expect(stateStore.state.events.filter((e) => e.type === "patrol_skipped_no_fp").length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("cooldown recheck notifies on recovery and supports optional auto-restore", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: true },
      detection: { confidenceThreshold: 70, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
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

    const enabledCalls = [];
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        checkHealth: async () => ({ ok: true }),
        runSingleDetection: async () => makeJob({ id: "j-rec", prediction: "gpt-6.3-astra", probability: 0.96 }),
      },
      magpieClient: {
        getSubscriptionProviders: async () => [
          { id: "codex", name: "ChatGPT", agent: "codex", accounts: [{ user: "cooled@example.com", enabled: false }] },
        ],
        enableAccount: async (args) => enabledCalls.push(args),
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const out = await engine.runDueCooldownRechecks();
    expect(out.length).toBe(1);
    expect(out[0].status).toBe("recovered");
    expect(out[0].restored).toBe(true);
    expect(enabledCalls).toEqual([{ agent: "codex", user: "cooled@example.com" }]);
    expect(alerts.length).toBe(1);
    expect(alerts[0].title).toContain("冷却恢复");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("retries transient sampling error and updates stale error status on cooldown still-degraded", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      detection: { confidenceThreshold: 70, retryOnError: 1, sampleParallel: 1, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    stateStore.state.accountStates["codex::stale@example.com::codex/gpt-6.3-astra"] = {
      provider: "codex",
      account: "stale@example.com",
      model: "codex/gpt-6.3-astra",
      status: "error",
    };
    stateStore.state.fusedAccounts["codex::stale@example.com"] = {
      provider: "codex",
      providerName: "ChatGPT",
      agent: "codex",
      account: "stale@example.com",
      model: "codex/gpt-6.3-astra",
      fusedAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      restoredAt: null,
    };
    stateStore.save();

    let attempts = 0;
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        runSingleDetection: async () => {
          attempts++;
          return attempts === 1
            ? makeJob({ id: "j-fail", state: "failed", targetState: "failed" })
            : makeJob({ id: "j-deg2", prediction: "gpt-5.6-luna", probability: 0.99 });
        },
      },
      magpieClient: { getSubscriptionProviders: async () => [] },
    });

    const evalRes = await engine.detectAndEvaluateWithRetry(
      { rule: configStore.get().targets[0], provider: "codex", account: "stale@example.com", model: "codex/gpt-6.3-astra" },
      { retryDelayMs: 1 },
    );
    expect(attempts).toBe(2);
    expect(evalRes.verdict).toBe("degraded");

    // Verify executeCooldownCheck overwrites stale "error" status with "degraded"
    attempts = 1; // next call directly returns degraded
    await engine.executeCooldownCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "stale@example.com", model: "codex/gpt-6.3-astra" },
      "codex::stale@example.com",
    );
    expect(stateStore.state.accountStates["codex::stale@example.com::codex/gpt-6.3-astra"].status).toBe("degraded");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("manual check on already-fused/paused account stays silent when still degraded and marks recovered_ready when healthy", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: true, delayMinutes: 3 },
      fuse: { enabled: true, minActiveAccounts: 1, durationHours: 0 },
      detection: { confidenceThreshold: 70, retryOnError: 0, autoCleanFingerprintHistory: false },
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
            ? makeJob({ id: "j-still-bad", prediction: "gpt-5.6-luna", probability: 0.99 })
            : makeJob({ id: "j-back-ok", prediction: "gpt-6.3-astra", probability: 0.97 }),
        cleanupHistory: async () => ({ deleted: 0, total: 1 }),
      },
      magpieClient: {
        getSubscriptionProviders: async () => [
          {
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            accounts: [
              { user: "paused@example.com", enabled: false },
              { user: "ok@example.com", enabled: true },
            ],
          },
        ],
      },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    // 1. Manual check while still degraded -> no recheck scheduled, no alert sent
    const r1 = await engine.runSingleCheckNow({ provider: "codex", account: "paused@example.com", model: "codex/gpt-6.3-astra" });
    expect(r1.status).toBe("degraded");
    expect(r1.fuseResult.action).toBe("already_disabled");
    expect(engine.pendingRechecks.size).toBe(0);
    expect(alerts.length).toBe(0);

    // 2. Manual check once recovered -> marks recovered_ready so user can one-click restore
    mode = "ok";
    const r2 = await engine.runSingleCheckNow({ provider: "codex", account: "paused@example.com", model: "codex/gpt-6.3-astra" });
    expect(r2.status).toBe("ok");
    expect(stateStore.state.accountStates["codex::paused@example.com::codex/gpt-6.3-astra"].status).toBe("recovered_ready");
    expect(stateStore.state.fusedAccounts["codex::paused@example.com"].recoveredReady).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("detects concurrent multi-account degradation as proxy/IP risk", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      recheck: { enabled: false },
      fuse: { enabled: false },
      detection: { confidenceThreshold: 70, autoCleanFingerprintHistory: false },
      targets: [{ id: "r1", enabled: true, provider: "codex", model: "codex/gpt-6.3-astra", accountScope: "all_enabled" }],
    });
    const stateStore = new StateStore(dir);
    const alerts = [];
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {
        runSingleDetection: async () => makeJob({ id: "j-deg", prediction: "gpt-5.6-luna", probability: 0.98 }),
      },
      magpieClient: { getSubscriptionProviders: async () => [] },
      notifyFn: async (_cfg, ev) => {
        alerts.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "acc1@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "primary", trigger: "schedule" },
    );
    expect(alerts[0].proxyRiskHint).toBeNull();

    await engine.executeCheck(
      { rule: configStore.get().targets[0], provider: "codex", providerName: "ChatGPT", agent: "codex", account: "acc2@example.com", model: "codex/gpt-6.3-astra" },
      { phase: "primary", trigger: "schedule" },
    );
    expect(alerts[1].proxyRiskHint).toContain("代理");
    expect(stateStore.state.proxyRiskAlerts.codex.count).toBe(2);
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
        getSubscriptionProviders: async () => [
          {
            id: "codex",
            name: "ChatGPT",
            agent: "codex",
            accounts: [
              { user: "a@example.com", enabled: true, quotas: [{ name: "7 days", used: 62, remaining: 38 }] },
            ],
          },
        ],
      },
      notifyFn: async (_cfg, ev) => {
        sent.push(ev);
        return [{ channel: "mock", ok: true }];
      },
    });

    const bj10am = new Date("2026-12-26T02:00:00.000Z"); // 10:00 Asia/Shanghai
    expect(await engine.maybeSendDailyDigest(bj10am)).toBe(true);
    expect(await engine.maybeSendDailyDigest(bj10am)).toBe(false); // same day skipped
    expect(sent.length).toBe(1);
    expect(sent[0].type).toBe("daily_digest");
    expect(sent[0].customLines.join("\n")).toContain("剩 38%");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("SpeedWatch zero-cost anomaly detection", () => {
  test("detects tok/s speed spike and served model mismatch from usage.jsonl lines", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    const lines = [];
    // 10 baseline requests at ~55 tok/s (2 hours ago)
    for (let i = 0; i < 10; i++) {
      lines.push(
        JSON.stringify({
          t: new Date(now - 3 * 3600 * 1000 + i * 1000).toISOString(),
          provider: "codex",
          providerAccount: "spike@example.com",
          req: "gpt-6.3-astra",
          served: "gpt-6.3-astra",
          out: 220,
          flow_ms: 4000, // 55 tok/s
          status: 200,
        }),
      );
    }
    // 10 recent requests at ~80 tok/s (+45% spike)
    for (let i = 0; i < 10; i++) {
      lines.push(
        JSON.stringify({
          t: new Date(now - 10 * 60 * 1000 + i * 1000).toISOString(),
          provider: "codex",
          providerAccount: "spike@example.com",
          req: "gpt-6.3-astra",
          served: "gpt-6.3-astra",
          out: 320,
          flow_ms: 4000, // 80 tok/s
          status: 200,
        }),
      );
    }
    // 2 recent requests with backend model mismatch
    for (let i = 0; i < 2; i++) {
      lines.push(
        JSON.stringify({
          t: new Date(now - 5 * 60 * 1000 + i * 1000).toISOString(),
          provider: "codex",
          providerAccount: "moved@example.com",
          req: "gpt-6.3-astra",
          served: "gpt-5.6-luna",
          out: 100,
          flow_ms: 2000,
          status: 200,
        }),
      );
    }

    // Prefixed req ("codex/gpt-6.3-astra") with unprefixed served ("gpt-6.3-astra") must NOT flag model_moved
    for (let i = 0; i < 4; i++) {
      lines.push(
        JSON.stringify({
          t: new Date(now - 3 * 60 * 1000 + i * 1000).toISOString(),
          provider: "codex",
          providerAccount: "normal@example.com",
          req: "codex/gpt-6.3-astra",
          served: "gpt-6.3-astra",
          out: 220,
          flow_ms: 4000,
          status: 200,
        }),
      );
    }

    const { metrics, anomalies } = analyzeUsageTail(lines, { nowMs: now, spikePercent: 25, minRecentSamples: 8 });
    expect(anomalies.length).toBe(2);
    expect(anomalies.find((a) => a.account === "spike@example.com")?.anomaly).toBe("speed_spike");
    expect(anomalies.find((a) => a.account === "moved@example.com")?.anomaly).toBe("model_moved");
    expect(metrics["codex::normal@example.com::gpt-6.3-astra"]?.recentMoved).toBe(0);
    expect(metrics["codex::normal@example.com::gpt-6.3-astra"]?.anomaly).toBeNull();
  });
});

describe("FingerprintPluginClient history cleanup", () => {
  test("deletes oldest managed ok jobs first and preserves degraded and user manual jobs", async () => {
    const dir = makeTmpDir();
    const stateStore = new StateStore(dir);
    const jobs = [];
    for (let i = 1; i <= 15; i++) {
      const id = `job-${String(i).padStart(2, "0")}`;
      jobs.push({ id, state: "completed", createdAt: `2026-12-25T00:${String(i).padStart(2, "0")}:00Z` });
      if (i <= 8) stateStore.recordManagedJob(id, { outcome: "ok" });
      else if (i <= 10) stateStore.recordManagedJob(id, { outcome: "degraded" });
      // 11..15 are manual user jobs (not in managedJobs)
    }

    const deletedIds = [];
    const client = new FingerprintPluginClient({
      getConfig: () => ({ connection: { fingerprintUrl: "http://127.0.0.1:3488" } }),
    });
    client.listJobs = async () => jobs;
    client.deleteJob = async (id) => {
      deletedIds.push(id);
    };

    const res = await client.cleanupHistory({ maxKeep: 10, stateStore });
    expect(res.deleted).toBe(5);
    expect(deletedIds).toEqual(["job-01", "job-02", "job-03", "job-04", "job-05"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("Notifier signing & dispatch", () => {
  test("computes valid signatures and dispatches to all enabled channels", async () => {
    const dt = signDingTalk("SECtest", 1700000000000);
    expect(dt.timestamp).toBe(1700000000000);
    expect(dt.sign.length).toBeGreaterThan(10);

    const fsSig = signFeishu("feishu-sec", "1700000000");
    expect(fsSig.sign.length).toBeGreaterThan(10);

    const whSig = signWebhookBody("wh-sec", '{"a":1}');
    expect(whSig.startsWith("sha256=")).toBe(true);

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
    expect(sent[1].body.msgtype).toBe("markdown");
    expect(sent[2].body.msg_type).toBe("interactive");
    expect(sent[2].body.sign).toBeTruthy();
    expect(sent[3].url).toContain("/bot123%3AABC/sendMessage");
    expect(sent[4].body.embeds[0].title).toContain("指纹哨兵");
    expect(sent[5].body.device_key).toBe("bark-key");
    expect(sent[6].headers["X-Guard-Signature-256"]).toContain("sha256=");
    expect(sent[6].headers["X-Custom"]).toBe("1");
  });

  test("formats concise 4-line alert in Asia/Shanghai timezone", () => {
    const c = buildNotificationContent({
      type: "confirmed_degraded",
      level: "critical",
      at: "2026-12-25T14:06:17.000Z", // 22:06:17 Beijing time
      provider: "codex",
      providerName: "ChatGPT",
      account: "demo-account@example.com",
      model: "codex/gpt-6.3-astra",
      prediction: "gpt-5.6-luna",
      probability: 0.9993,
      firstCheck: { prediction: "gpt-5.6-luna", probability: 1.0 },
      secondCheck: { prediction: "gpt-5.6-luna", probability: 0.9993 },
      shortAction: "已自动停用（手动恢复，池内剩 1 个可用）",
      title: "🚨 账号降智已自动熔断",
    });
    expect(c.lines.length).toBe(4);
    expect(c.markdown).toContain("gpt-6.3-astra → **gpt-5.6-luna**");
    expect(c.markdown).toContain("12-25 22:06:17");
    expect(c.markdown).not.toContain("指纹任务 ID");
  });
});

describe("Schedule window & Config secret masking & HTTP Server", () => {
  test("schedule window respects work hours and weekdays", () => {
    const wed10 = new Date("2026-12-23T10:00:00");
    const wed23 = new Date("2026-12-23T23:00:00");
    const sun10 = new Date("2026-12-27T10:00:00");
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, wed10)).toBe(true);
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, wed23)).toBe(false);
    expect(isWithinScheduleWindow({ workDaysOnly: true, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 }, sun10)).toBe(false);
  });

  test("server enforces auth, serves health, and preserves masked secrets on PUT /api/config", async () => {
    const dir = makeTmpDir();
    const configStore = new ConfigStore(dir);
    configStore.save({
      schedule: { enabled: false },
      notifications: { dingtalk: { enabled: true, webhook: "https://dt.example/real", secret: "SECreal" } },
    });
    const stateStore = new StateStore(dir);
    const fpClient = { checkHealth: async () => ({ ok: true, version: "0.2.10", jobsCount: 5 }), getModelsAndAccounts: async () => ({ models: [], accounts: [] }) };
    const magpieClient = { checkHealth: async () => ({ ok: true, providerCount: 2 }), getSubscriptionProviders: async () => [] };
    const engine = new GuardEngine({ configStore, stateStore, fpClient, magpieClient });

    const srv = await startGuardServer({ port: 0, configStore, stateStore, fpClient, magpieClient, engine });
    try {
      const hRes = await fetch(`http://127.0.0.1:${srv.port}/_guard/health`);
      expect(hRes.status).toBe(200);

      const unauth = await fetch(`http://127.0.0.1:${srv.port}/api/config`);
      expect(unauth.status).toBe(401);

      const authHeaders = { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" };
      const getCfg = await (await fetch(`http://127.0.0.1:${srv.port}/api/config`, { headers: authHeaders })).json();
      expect(getCfg.notifications.dingtalk.webhook).toBe(MASKED_PLACEHOLDER);

      // Sending masked placeholder back should keep original real secret intact
      const putRes = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          detection: { confidenceThreshold: 75 },
          notifications: { dingtalk: { enabled: true, webhook: MASKED_PLACEHOLDER, secret: MASKED_PLACEHOLDER } },
        }),
      });
      expect(putRes.status).toBe(200);
      expect(configStore.get().detection.confidenceThreshold).toBe(75);
      expect(configStore.get().notifications.dingtalk.webhook).toBe("https://dt.example/real");
      expect(configStore.get().notifications.dingtalk.secret).toBe("SECreal");
      expect(sanitizeConfigForUI(configStore.get()).notifications.dingtalk._configured).toBe(true);

      // Verify XSS sanitization & server-rendered version badge on GET /
      const htmlRes = await fetch(
        `http://127.0.0.1:${srv.port}/?theme=%3C/script%3E%3Cscript%3Ealert(1)%3C/script%3E&lang=zh%3Cimg%3E`,
      );
      const html = await htmlRes.text();
      expect(htmlRes.status).toBe(200);
      expect(html).not.toContain("alert(1)");
      expect(html).not.toContain("__GUARD_VERSION__");
      const pkgVer = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "..", "package.json"), "utf8")).version;
      expect(html).toContain(`v${pkgVer}`);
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
    // Also inject a stale >30m entry that should be pruned on restart
    stateStore1.state.pendingRechecks["codex::stale@example.com::codex/gpt-6.3-astra"] = {
      dueAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
      provider: "codex",
      account: "stale@example.com",
      model: "codex/gpt-6.3-astra",
    };
    stateStore1.save();
    eng1.stop();

    // Simulate process restart with fresh StateStore and GuardEngine
    const stateStore2 = new StateStore(dir);
    const eng2 = new GuardEngine({ configStore, stateStore: stateStore2, fpClient: {}, magpieClient: {} });
    eng2.restorePendingRechecks();
    expect(eng2.pendingRechecks.size).toBe(1);
    expect(eng2.pendingRechecks.has("codex::recheck@example.com::codex/gpt-6.3-astra")).toBe(true);
    expect(stateStore2.state.pendingRechecks["codex::stale@example.com::codex/gpt-6.3-astra"]).toBeUndefined();
    eng2.stop();

    // Verify 15s quota cache avoids duplicate HTTP calls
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
});
