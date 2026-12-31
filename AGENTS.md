# AGENTS.md

本文件为 `magpie-fingerprint-guard`（指纹哨兵）仓库的协作规范，适用于在此仓库中阅读、修改和测试代码的 AI Agent 与贡献者。

## 项目概览

- 定位：面向 Magpie 的独立模型降智巡检与自动熔断插件（零第三方 npm 运行依赖，内置 `vendor/lmfpd-sdk`）。
- 运行时：Bun（`>=1.4.4`，ESM JavaScript，无构建步骤）。
- 测试框架：Bun 内置测试运行器（`bun test`）。

## 目录结构

```text
src/
  plugin.js          Magpie 插件与页面服务入口
  cli.js             独立 CLI 启动入口
  engine.js          巡检、二次确认、熔断与冷却复测主引擎
  local-detector.js  本地指纹检测器、云端指纹库同步与校验
  magpie-client.js   Magpie 网关 API 客户端
  config.js          配置读写、校验、脱敏
  storage.js         状态与任务详情原子持久化
  server.js          Web 管理页与 API 服务
  scheduler.js       定时调度
  speed-watch.js     吐字速度异常监控
  notifier.js        7 渠道告警推送与签名
  evaluator.js       判定评估
  headers.js         请求头解析与透传
ui/                  前端管理页（纯 HTML / CSS / ES Module，无打包）
page/                Magpie 侧边栏页面桥接入口
tests/               自动化测试（tests/*.test.js）
vendor/              内置 lmfpd-sdk 与基础指纹库
scripts/             SDK 同步维护脚本
```

## 常用命令

```bash
bun test
bun src/cli.js
```

## 编码与架构约定

- 保持零外部 npm 运行依赖，仅使用 Bun / Node 内置模块与 `vendor/` 内置代码。
- 避免破坏性更改持久化格式（`config.json`、`state.json`、`jobs/*.json`）；新增配置字段必须提供向后兼容默认值并在 `src/config.js` 中做好校验与脱敏。
- UI 文案须同时维护 `ui/i18n.js` 中英文键值，不要遗漏翻译。
- 测试不得访问真实外网或写入真实 `~/.config/magpie`；网络与文件系统均通过本地 mock server 与临时目录隔离。

## 红-绿回归验证（修复 Bug 必做）

所有 Bug 修复（PR 标题或直推 `main` 的 commit 标题以 `fix` / `bugfix` / `hotfix` 开头，或 PR 带有 `bug` / `fix` / `regression` 标签）均会自动触发 CI 红-绿回归门禁，本地也必须严格遵守以下流程：

1. **必须附带回归测试**：在 `tests/` 中新增或补充能够稳定复现该 Bug 的自动化测试。
2. **先验红（Red，改前必败）**：
   - 仅保留新增/修改的测试文件，将生产代码（`src/`、`ui/`、`page/`、`scripts/`）临时还原到修复前状态；
   - 运行 `bun test tests/<相关测试文件>`，确认测试产生**真实的行为断言失败（`(fail)`）**；
   - 编译/语法/导入错误或跳过测试（`skip`）均不算有效红灯。
3. **再验绿（Green，改后必过）**：
   - 恢复修复代码，运行 `bun test`，确认新增测试及全量测试全部通过（`PASS`）。
4. **测试编写约束**：
   - 回归测试优先通过已有公开导出、HTTP 接口或端到端状态断言，不要仅为了断言而强依赖本次修复新导出的内部符号，以便 CI 在 `base` 分支自动倒带验红时能正常加载并触发真实行为失败。
5. **留痕要求**：
   - 在 commit message 或 PR 描述中贴出**改前红灯失败摘要**与**改后绿灯验证命令**。
   - 仅当修改确实无法用自动化测试覆盖（如纯文案、文档、CSS 样式微调）时，才可在 PR 上添加 `skip-red-green` 标签或在直推 commit 中添加 `[skip-red-green]` 标记并说明原因。
