# DSH Agent MCP

**让 Claude Code、Codex、Cursor、OpenCode 和 Antigravity 把任务委派给你本机的 DSH。**

[English](README.md) | 简体中文

[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.2-blue)
[![MCP](https://img.shields.io/badge/MCP-STDIO%20%7C%20HTTP-8A2BE2)](https://modelcontextprotocol.io/)
[![License: MITNC-1.1](https://img.shields.io/badge/license-MITNC--1.1-lightgrey)](LICENSE)

首次派发会在 DSH 中创建一个**独立会话**，后续可以在原会话继续返工，沿用 DSH 已有的模型和权限设置——不需要第二个 DSH，也不需要把模型凭证交给 Agent。

![DSH 侧栏中的委派会话](docs/images/delegation-sidebar.png)

## 为什么需要它

主 Agent（如 Codex）擅长规划和验收，但把大量阅读、编写、自测都压在一个上下文里既慢又贵。本插件把可独立验收的子任务交给本机 DSH 执行：

- **独立会话，可追溯**：每个任务对应一个 DSH 原生会话，在侧栏「委派」中按项目浏览，点开即是完整对话。
- **原会话续聊**：`dsh_send` 在同一会话追加返工轮次，保留上下文；你在 DSH 手动插话后，经确认仍可继续自动追加。
- **沿用 DSH 的一切**：模型选择、文件访问、命令审批、沙箱都由 DSH 管理，插件不新增权限，也不需要第二份 API Key。
- **一键接入五个客户端**：插件页点击「接入」即完成 MCP 配置 + `dsh-delegate` 技能安装，支持启用、禁用、更新、修复和卸载，自动备份原配置。
- **完整的任务生命周期**：派发、等待（单个或 1–32 个批量）、反问回答、取消、关闭、历史查询、失败接管检查、结构化执行报告。
- **用量概览**：侧栏汇总所有项目的累计 Token、会话数、轮次与项目排行。
- **跨重启恢复**：DSH 重启后用原任务 ID 继续查询；递归委派自动拒绝，防止 Agent 套娃。

## 快速开始

要求：Node ≥ 22.19、DSH Desktop ≥ 0.3.0-rc.2、至少一个受支持的客户端。

```sh
git clone https://github.com/mr-hanlu/dsh-agent-mcp.git && cd dsh-agent-mcp
npm ci
npm run build
```

1. 在 DSH 插件页添加本地目录，选择本仓库并启用插件。
2. 展开「DSH Agent MCP → 客户端接入」，点击目标客户端旁的**接入**。
3. 重启客户端，新开会话，对主 Agent 说：「把 XXX 任务委派给 DSH」。

也可以用 CLI 接入（以 Codex 为例，其他客户端替换参数）：

```sh
node build/cli.js setup codex
node build/cli.js doctor codex   # 只读诊断，不派发任务
```

详见[安装与卸载](INSTALL.md)。

## 使用示例

对主 Agent 说：

> 把「修复设置页筛选在空输入时报错」委派给 DSH，完成后验收它的改动。

主 Agent 按 `dsh-delegate` 技能执行：

```js
dsh_spawn({ cwd, task: "…", title: "修复设置页筛选" })  // 创建独立会话
dsh_wait({ taskId })                                   // 等待结果或反问
dsh_respond({ taskId, requestId, answers })            // 回答执行者的反问
dsh_send({ sessionId, task: "沿用原范围修复剩余问题" }) // 原会话返工
```

共 11 个工具，覆盖派发、等待、反问、续聊、取消、关闭、列表、历史、会话详情、策略与模型查询。完整流程见[使用指南](GUIDE.md)。

## 工作原理

```
MCP 客户端 (Claude Code / Codex / Cursor / OpenCode / Antigravity)
   │  STDIO（推荐，自动发现本机 DSH 并派生凭证）
   ▼
dsh-agent-mcp 代理 ──── 也可 Streamable HTTP 直连（Bearer 令牌）
   │  仅监听 127.0.0.1
   ▼
本机 DSH 插件 ──► 独立 DSH 会话（模型、权限、审批均沿用 DSH）
```

- 代理按启动目录（或 `DSH_PROJECT_ROOT`）划分项目，同项目根的客户端共享委派记录。
- 每次转发前重新认证；令牌只存在本机，不需要发给 Agent。
- 委派索引保存在本机，DSH 同端口重启后可恢复查询。

## 安全与信任边界

面向**单机、单用户、可信客户端**。只接入你信任的客户端：

- 项目过滤只控制委派记录和起始目录，**不是安全沙箱**；文件访问、命令、网络与审批全部由 DSH 管理。
- 任务内容会发送给 DSH 所使用的模型服务，请勿委派含敏感数据的任务。
- 令牌不能防御能读取同一用户私有文件的进程。
- 插件拒绝委派会话再次委派（递归防护），主 Agent 负责验收执行者的自报结果。

详见[产品与安全边界](docs/DEVELOPMENT.md#产品与安全边界)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [INSTALL.md](INSTALL.md) | 安装、接入、升级、诊断与卸载 |
| [GUIDE.md](GUIDE.md) | 完整使用指南：委派策略、续聊、批量等待、失败接管、用量 |
| [docs/DESIGN.md](docs/DESIGN.md) | 架构与设计决策 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 开发路线图 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 开发任务清单与验收记录 |

## 开发

```sh
npm test          # 构建 + 真实 MCP SDK 客户端 + 模拟 Host 的离线测试
```

若本机有解包后的 DSH 运行时，可追加契约测试：

```sh
DSH_MODULES=/path/to/dsh/node_modules node --test tests/dsh.contract.mjs tests/permissions.contract.mjs
```

欢迎按 [ROADMAP](docs/ROADMAP.md) 认领任务；提交前请跑通 `npm test`。

## 许可证

[MITNC-1.1（MIT + No Capture）](LICENSE) —— 基于 MIT 的**源码可用（source-available）**许可证，附加「禁止捕获」条款：对公众模型限制研究能力、却对内部模型不设限的 AI 厂商被排除在授权之外，不得将本作品用于训练、蒸馏、评测等用途。它**不是 OSI 认证的开源许可证**；本仓库依赖的第三方组件仍遵循各自的许可证。条款全文以 [LICENSE](LICENSE) 为准，原始文本见 [the-shop/mitnc](https://github.com/the-shop/mitnc)。
