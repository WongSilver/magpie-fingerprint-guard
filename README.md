# Magpie Fingerprint Guard（指纹哨兵）

简体中文 · [English](README.en.md) · [Magpie](https://github.com/yetone/magpie) · [Magpie Fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)

一个零第三方依赖的 [Magpie](https://github.com/yetone/magpie) 侧栏页面插件：直接调用已安装的社区「模型指纹」插件（`@magpie-community/page-fingerprint`），为多账号订阅池提供 **定时巡检、二次确认、异常推送、自动熔断** 全闭环防护。

---

## 为什么做这个插件（解耦复用原则）

- **不内嵌、不复制模型指纹代码与参考库**：本插件仅在运行期通过本地 HTTP API（默认 `http://127.0.0.1:3488`）调用已安装的 `@magpie-community/page-fingerprint` 服务。
- **自动跟随最新模型**：当官方/社区模型指纹插件发布新版本、更新参考库或新增新模型时，照常更新原插件即可，本插件动态读取模型列表并自动适配，零维护成本。
- **未装指纹插件也有防呆保护**：如未安装或停用模型指纹插件，不会影响 Magpie 运行，也不会触发误熔断，界面会给出明确安装引导并温和跳过巡检。

---

## 核心功能

1. **定时自动巡检**
   - 支持按周期（如每 1h / 2h / 4h / 6h）、仅工作日、指定工作时段自动巡检启用中的订阅账号；
   - 串行调度且遇到手动检测自动礼貌排队等待，不冲突；
   - 自动滚动清理旧的正常指纹记录（默认上限 120 条），防止触碰模型指纹插件 200 条历史硬上限。
2. **二次确认防误杀**
   - 预测模型与预期不符且置信度达到阈值（默认 `>= 70%`，可调）时，标记为疑似降智；
   - 默认间隔 **3 分钟** 自动针对该账号定向复测一次：复测正常则自动解除预警，连续两次确认降智才定性告警与熔断；
   - 采样失败/网络超时/置信度不足绝不误熔断，支持模型等价预测白名单。
3. **极简异常推送**
   - 原生支持 **钉钉群机器人（支持 HmacSHA256 加签与 @人）**、**企业微信群机器人**、**飞书群机器人（支持加签彩色卡片）**、**通用 Webhook（支持 HMAC 签名与自定义 Headers）**；
   - 支持「**测试并保存**」一键验通，消息精简为 4 行直白卡片，一眼看清账号、降智模型、处置结果与时间。
4. **自动熔断与保底保护**
   - 二次确认降智后自动调用本机 Magpie 原生接口（`POST /api/login/off`）暂停该账号；
   - 支持「**停用直到手动恢复**（默认）」或定时冷却（`1h / 24h / 72h / 168h` 后自动恢复）；
   - 内置 **保底保护（默认至少保留 1 个可用账号）**：若池中只剩最后一个可用号，仅发紧急告警而不自动关停，避免全员断流；
   - 可在页面随时对已暂停账号单独「立即检测」验证是否冷却恢复，并支持一键「恢复启用」。

---

## 安装

### 1. 前置条件
- 支持 `page.service` 的 Magpie 版本与 Bun 1.4.2+；
- 已安装并启用社区「模型指纹」插件：
  ```sh
  magpie plugin add @magpie-community/page-fingerprint
  ```

### 2. 安装「指纹哨兵」

直接从 GitHub 安装：

```sh
magpie plugin add github:WongSilver/magpie-fingerprint-guard
```

或克隆到本地目录安装：

```sh
git clone https://github.com/WongSilver/magpie-fingerprint-guard.git
magpie plugin add ./magpie-fingerprint-guard
```

安装完成后，在 Magpie 左侧插件栏点击 **「指纹哨兵」** 即可进入可视化界面配置监控模型、策略与群机器人通知。

---

## 运行机制与隐私安全

- **仅监听本机回环**：插件服务仅绑定 `127.0.0.1:3489`（可通过插件选项 `port` 自定义），在 `magpie web` 远程模式下通过 Magpie 内置反代安全访问，无需额外开放公网端口。
- **动态鉴权与密钥脱敏**：每次启动生成随机 Bearer Token 保护本地 API；配置文件与状态持久化在 `~/.config/magpie/fingerprint-guard/`（权限 `0600`），前端页面对已保存的 Webhook / Secret 自动脱敏显示。
- **环境变量支持**：
  - `MAGPIE_GUARD_PORT`：自定义服务端口（默认 `3489`）
  - `MAGPIE_FINGERPRINT_PORT` / `MAGPIE_FINGERPRINT_URL`：自定义模型指纹插件地址（默认自动读取配置或 `http://127.0.0.1:3488`）
  - `MAGPIE_GUARD_DATA_DIR`：自定义数据目录
  - `MAGPIE_GUARD_TZ`：通知消息显示时区（默认 `Asia/Shanghai`）

---

## 本地开发与测试

零外部 npm 依赖，使用 Bun 直接运行测试或启动调试服务：

```sh
bun test
bun src/cli.js
```

## 开源协议

基于 [MIT License](LICENSE) 开源。
