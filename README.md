# Codex Eval · Magpie 多账号降智对比测试

基于 [M24VC/magpie-codex-eval](https://github.com/M24VC/magpie-codex-eval)（MIT）二开的 **Magpie Page 插件**（`v0.3.0`）。

在保留原有 **84 模型 Dubias 数字指纹库** 与官方一键更新能力的基础上，围绕实际使用痛点完成了四项核心重构：

1. **界面与交互重做**：采用接近 Magpie / Linear 的极简开发者工作台设计，内置浅色 / 深色（跟随宿主或手动切换）双主题与并排对比卡片网格，支持 简体中文 / 繁體中文 / English。
2. **非阻塞异步执行与实时流式进度**：发起测试不再锁死界面，可同时运行多个测试批次；每张账号卡片实时呈现排队 / 连接 / 思考 / 流式生成状态、TTFT、计时器、重试次数与流式输出预览。
3. **本地持久化历史记录**：测试批次、配额变化、原始回复、鹈鹕 HTML/SVG 动画与人工对比标签（正常 / 疑似降智 / 异常 / 待复测）自动原子写入本机 `<magpieConfigDir>/codex-eval-data/`（不存任何凭证或密钥），支持筛选、搜索、查看对比、导出 JSON 与删除。
4. **多账号并发对比测试**：支持按供应商筛选、搜索与批量勾选账号，卡片内实时显示 `5h` 剩余额度与测试前后 `5h 消耗 Δ%`；支持 **1–6 并发控制**、**错峰启动间隔（0–15s）**、单卡片取消、一键重试失败账号，以及 **画鹈鹕（HTML 2D / SVG 多合一） / 糖果题 / 指纹检测 / 自定义提示词** 四种测试。

所有请求均通过 `X-Magpie-Account` 钉死指定账号、使用独立 `X-Magpie-Session` 隔离会话，并在完成后调用 `/v1/magpie/route` 核验路由，绝不静默换号。

## 安装到 Magpie

```powershell
magpie plugin add github:nyaru177/magpie-codex-eval
```

或从本地目录安装（推荐开发时使用）：

```powershell
magpie plugin add C:\path\to\magpie-codex-eval
```

需要：
- 支持 `page.service`、`/v1/magpie/accounts` 与 `X-Magpie-Account` 的 Magpie 版本（已验证 `0.1.6886`）
- Magpie 内置 Bun 插件宿主（`1.4.2+`）或 Node.js `20+`

> 本地服务仅绑定 `127.0.0.1:3492`（可通过插件选项 `port` 修改），并已修复上游 `frame-ancestors 'self'` 导致 Windows 桌面端内嵌 iframe 显示「127.0.0.1 拒绝连接。」的问题。

## 开发与测试

```powershell
# 启动独立演示（5 个模拟账号 + 实时流式 SSE，不消耗真实额度）
npm start

# 运行测试（Node）
npm test

# 运行测试（Bun）
bun test
```

## 安全与风控说明

- 插件**不读取** `logins.json` 或任何供应商凭证，调用密钥仅在服务端读取，绝不下发浏览器。
- 每次 API 调用均需随机 `X-Codex-Eval-Token`；仅允许 loopback Host 与合法来源；模型生成的 HTML/SVG 通过严格 `sandbox=""` 与受限 CSP 的 `srcdoc` iframe 隔离渲染（禁用脚本与网络）。
- 并发批量测试会同时消耗所有选中账号的额度；短时间内用同一 IP 向多个账号发送相同提示词可能触发风控或 `429`/`529`，建议合理控制并发上限与错峰间隔。
- 本项目不内置定时轮询。

## 致谢

- 上游项目：[M24VC/magpie-codex-eval](https://github.com/M24VC/magpie-codex-eval)（MIT）
- 指纹检测与参考库：沿用上游 `data/fingerprint/` 与 [lmfpd-data](https://github.com/Ikaleio/dubias)
