import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore, MASKED_PLACEHOLDER, sanitizeConfigForUI } from "../src/config.js";
import { GuardEngine, evaluateFingerprintJob, isWithinScheduleWindow } from "../src/engine.js";
import { FingerprintPluginClient } from "../src/fingerprint-client.js";
import { buildNotificationContent, dispatchNotifications, signDingTalk, signFeishu, signWebhookBody } from "../src/notifier.js";
import { startGuardServer } from "../src/server.js";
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

  test("returns error on incomplete job without false degradation", () => {
    const ev = evaluateFingerprintJob(makeJob({ state: "failed", targetState: "failed" }), "codex/gpt-6.3-astra");
    expect(ev.verdict).toBe("error");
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
      return new Response(JSON.stringify({ errcode: 0, code: 0 }), { status: 200 });
    };

    const results = await dispatchNotifications(
      {
        dingtalk: { enabled: true, webhook: "https://oapi.dingtalk.com/robot/send?access_token=abc", secret: "SEC123", atAll: false, atMobiles: "13800000000" },
        wecom: { enabled: true, webhook: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz" },
        feishu: { enabled: true, webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/123", secret: "fssec" },
        webhook: { enabled: true, url: "https://example.com/hook", secret: "whsec", headersJson: '{"X-Custom":"1"}' },
      },
      { type: "test", at: new Date().toISOString() },
      mockFetch,
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(sent.length).toBe(4);
    expect(sent[0].url).toContain("sign=");
    expect(sent[1].body.msgtype).toBe("markdown");
    expect(sent[2].body.msg_type).toBe("interactive");
    expect(sent[2].body.sign).toBeTruthy();
    expect(sent[3].headers["X-Guard-Signature-256"]).toContain("sha256=");
    expect(sent[3].headers["X-Custom"]).toBe("1");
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
    } finally {
      engine.stop();
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
