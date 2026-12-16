# DSH Agent MCP

将已有 DeepSeek Harness Host 的独立会话提供给支持 Streamable HTTP 的 MCP 客户端。原型针对桌面版 **0.3.0-rc.2**，每个任务创建一个普通会话。无需另启 DSH 或配置第二份模型凭证。

参与开发请查看源码仓库中的 [本地开发任务清单](docs/DEVELOPMENT.md)，从 v0.3.0 的 Codex 接入与联调开始。

## 本地试用

1. 使用 Node 24，在仓库执行 `npm ci` 和 `npm test`。测试包含编译和本机临时端口通信。
2. 在 DSH 插件页添加本地目录，选择本仓库的绝对路径。修改源码后重新执行 `npm run build` 并重载插件。也可用 `npm pack` 生成安装包。
3. 打开 **插件 → 已安装 → DSH Agent MCP** 或 **设置 → DSH Agent MCP**。两个入口共用同一份配置。可直接使用默认配置。默认并行上限为 4，本机端口为 47821。更改端口后请同步更新客户端地址和令牌。若新端口被占用，原地址继续服务，请选择空闲端口并重新保存。
4. 插件首次启动生成独立令牌。将下列环境变量传给启动 MCP 客户端的进程。不要把令牌写入项目或对话。

```sh
export DSH_AGENT_TOKEN="$(cat "$HOME/.dsh/dsh-agent-mcp/47821/token")"
curl -fsS -H "Authorization: Bearer $DSH_AGENT_TOKEN" http://127.0.0.1:47821/health
```

健康检查应返回 `ok`。客户端使用 URL `http://127.0.0.1:47821/mcp` 和 Bearer 认证。例如在 Codex 配置中添加以下条目，确保启动 Codex 的进程继承该环境变量。

```toml
[mcp_servers.dsh_agent]
url = "http://127.0.0.1:47821/mcp"
bearer_token_env_var = "DSH_AGENT_TOKEN"
tool_timeout_sec = 65
```

可选的 [dsh-delegate](skills/dsh-delegate/SKILL.md) 放在调用方的技能目录。DSH 侧只需要插件。

## 什么时候委派

用户明确点名 DSH 时，在授权范围内按要求派发。其余情况只自动委派判断成本低、能独立验收且确实节省上下文或重复劳动的工作。无需切换模式。

| 请求 | 主 Agent 如何处理 |
|---|---|
| 让 DSH 查 README 的启动命令 | 直接委派这项小任务 |
| 查一下启动命令 | 自己查阅 |
| 阅读数百份迁移记录，整理弃用项并决定迁移顺序 | DSH 按字段提取证据，主 Agent 决定顺序 |
| 批量替换固定字符串 | 用本地工具完成 |

主 Agent 为每项任务指定工作目录、可访问文件、允许操作、交付格式和验收标准。默认只返回摘要和证据。确需保存时，在授权范围内指定路径及覆盖规则。详见[派发示例](skills/dsh-delegate/references/examples.md)。这些约定由调用方和执行者遵循，插件仅校验起始目录等运行参数，不提供文件级隔离。

## 委派设置

- **工作目录**由主 Agent 在每次调用 `dsh_spawn` 时传入 `cwd`，必须是 DSH 所在机器上已存在的绝对目录。可展开「限制起始目录」填写允许的根目录，每行一个，包含子目录。
- **升级提醒** 从 0.2.0 起，空白名单允许调用方指定任意有效目录。旧版非空白名单仍生效。若不希望开放任意目录，请先配置限制再连接客户端。仅向可信调用方提供令牌。
- **子智能体最大并行数**可设置为 1–32，只计本插件的委派。创建中、执行中、排队及待审批的任务占用名额。满额时会检查 Host 状态并释放已结束的名额。结果可继续读取，读取后仍建议用 `dsh_close` 清理句柄。调低上限不终止已运行的任务。
- **模型选择**优先使用本次任务的 `selection`，其次使用插件默认模型，最后跟随 DSH 默认模型。外部主 Agent 的模型可能不在 DSH 目录中。模型不可用时会报错，不自动切换。关闭「允许主 Agent 指定模型」后，携带 `selection` 的请求会被拒绝。MCP 无法判定是谁决定了模型，调用方 Skill 负责遵循用户的明确选择。

## 验收流程

先用临时空目录和无敏感数据的测试配置。以下流程会使用 DSH 的模型额度。

1. 记录 DSH 默认模型。调用 `dsh_models` 查看可用目录，选择不同的模型。
2. 调用 `dsh_spawn`，将示例路径和模型替换为实际值。省略整个 selection 可使用默认模型。

```json
{
  "cwd": "/Users/me/projects/demo",
  "task": "不要使用工具，不要修改文件，只回复 DSH_OK。",
  "selection": { "provider": "provider-id", "model": "model-id" }
}
```

3. 用返回的 `taskId` 调用 `dsh_wait`。默认等待 20 秒，可传 `timeoutMs`，范围 100–55000。超时仅结束等待。遇到 `input-required` 请在 DSH 界面处理问题或审批。断线后用 `dsh_list` 找回句柄。
4. 核对 `completed` 和 `DSH_OK`，在 DSH 新建普通会话确认默认模型未变。结果按请求 ID 和 turn/end 匹配，仅返回最后一条助手消息的文本，最多 12000 个 UTF-16 码元。混入其他用户输入会返回 `ambiguous`，没有可确认的完整轮次会返回 `unconfirmed`。
5. 如需中止已开始的轮次，调用 `dsh_cancel` 后继续等待。DSH 取消会保留排队输入。空闲后调用 `dsh_close` 释放句柄，历史仍由 DSH 管理。

## 使用边界

- 只监听 IPv4 回环地址，拒绝带 Origin 的请求。每个端口使用一个令牌，持有该令牌的客户端共享该实例的所有委派。只接入可信客户端。接口不接受任意 DSH 会话 ID。
- roots 校验解析符号链接后的起始目录。文件访问、命令、网络和审批均沿用 DSH 权限，插件没有额外只读沙箱。任务和代码可能发送给 DSH 所用模型服务。不要在委派会话中手动插入任务。
- 句柄只保存在插件内存。客户端重连可恢复，Host 重启或插件重载后需要在 DSH 中接管原会话。卸载不会取消已提交任务。创建会话后若选模或提交失败，DSH 可能保留空会话。
- 暂不支持多轮追加、代答审批、跨重启恢复或自动超时终止。

## 离线验证

`npm test` 使用真实 MCP SDK 客户端和模拟 Host。若本地另有解包后的 DSH 0.3.0-rc.2 运行时，可执行下列额外测试。

```sh
DSH_MODULES=/path/to/dsh/node_modules node --test tests/dsh.contract.mjs
```

该测试使用 DSH 实际的 AgentModel、SessionController、SessionCommandController 和 StateController，模拟 Agent 注册表、状态监听和模型回复。完整桌面插件加载、实际模型调用和 GUI 交互仍需按上面的流程验收。
