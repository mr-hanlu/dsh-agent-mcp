# 将 DSH Agent MCP 接入本机客户端

适用于单机、单用户、可信客户端。只从已核实来源的仓库或安装包运行代码。以下命令以仓库根目录为工作目录。不会安装第二个 DSH，也不需要把令牌发给 Agent。

## 从插件页接入

在本机 DSH 启用插件，打开「DSH Agent MCP → 客户端接入」，点击目标客户端旁的「接入」。该操作立即注册用户级 MCP 并复制完整的 `dsh-delegate` 技能，无需再点「保存设置」。支持逐个接入、启用、禁用、更新、修复和解除接入。管理操作通过 DSH 所有者通道执行，外部 MCP 工具不提供安装权限。

列表展示支持的目标，不代表本机已安装这些应用。「已配置」表示托管的配置或技能文件校验通过。重启目标客户端并在新会话检查工具与技能是否可见。首次连接可能需要在客户端单独批准。不同客户端对同名 Skill 的搜索顺序不同，项目级或共享技能也可能生效。

| 客户端 | CLI 参数 | 默认 MCP 文件 | Skill 的父目录 |
| --- | --- | --- | --- |
| Claude Code | `claude` 或 `claude-code` | `~/.claude.json` | `~/.claude/skills` |
| Codex | `codex` | `~/.codex/config.toml` | `~/.agents/skills` |
| Cursor | `cursor` | `~/.cursor/mcp.json` | `~/.cursor/skills` |
| OpenCode | `opencode` | `~/.config/opencode/opencode.json` 或已有的 `.jsonc` | `~/.config/opencode/skills` |
| Antigravity | `antigravity` | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills` |

仅存在旧版 Antigravity 配置时沿用 `~/.gemini/antigravity/`。[OpenCode v2](https://opencode.ai/docs/migrate-v1) 兼容 v1 配置。新文件默认使用 v1 形式，已有 v2 的 `mcp.servers` 则沿用。OpenCode 同时存在两种配置文件或显式指定自定义配置时会停止，请先核实目标。支持 `XDG_CONFIG_HOME`、`CLAUDE_CONFIG_DIR` 和 `CODEX_HOME`，插件页以 DSH 进程环境为准。

## 从源码安装

下文以 Codex 为例。其他客户端将命令中的 `codex` 替换为表中参数。兼容旧用法，只有 `doctor`、`update` 和 `uninstall` 省略目标时默认操作 Codex。不要在管理其他客户端时省略目标。

1. 准备 Node 24、npm、目标客户端和 DSH Desktop 0.3.0-rc.2 或更高版本。将本仓库放在长期保留的位置。先构建插件和代理。

   ```sh
   npm ci
   npm run build
   ```

2. 在 DSH 插件页添加本地目录，选择本仓库并启用插件。若已安装旧版，请重载插件。首次运行会在当前用户的 DSH 目录生成私有令牌。
3. 确认当前用户和 `CODEX_HOME` 指向目标配置。避免同时编辑配置。执行以下命令。

   ```sh
   node build/cli.js setup codex
   node build/cli.js doctor codex
   ```

4. 升级时请同时更新插件和代理。确认代理从项目根目录启动，或按[项目范围说明](GUIDE.md#项目范围与历史)设置独立的项目目录。重启 Codex 并新开会话，确认工具列表包含 `dsh_agent` 的十一个工具，技能列表能找到 `dsh-delegate`。不要为了验证安装直接派发任务。

没有独立 CLI 时，安装器仍可为桌面应用写入配置。安装允许 DSH 离线，工具发现要求 DSH 在线。多实例时使用 `node build/cli.js setup codex --port 47821` 绑定目标端口。安装后可用 `node build/cli.js update --port 47822` 切换。省略端口会保留先前选择，要恢复自动发现可卸载后重新安装。

## 会修改什么

- 在 `$CODEX_HOME/config.toml`（默认 `~/.codex/config.toml`）添加带标记的 `mcp_servers.dsh_agent` 段，仅写入 Node 与入口的绝对路径、连接参数和超时。代理启动时自动发现服务和读取凭证。
- 将完整 Skill 复制到 `~/.agents/skills/dsh-delegate/`，包含示例及元数据。此目录由同一用户的多个 Codex 配置共享。切换 `CODEX_HOME` 不会隔离 Skill。
- Codex 在 `$CODEX_HOME/dsh-agent-mcp/`，其他客户端在 `~/.dsh/dsh-agent-mcp/clients/<客户端>/` 保存安装记录和修改前的 `backup-*` 备份。备份包含原配置文件，可能含 Claude 账户信息和其他 MCP 的敏感配置，请保留在本机。重复安装相同版本不会重复写入。
- 启停、超时、环境变量和工具权限等设置可以保留。客户端调整字段顺序或移除 Codex 注释标记也不会单独触发冲突。更新时保留禁用状态。
- 禁用只影响 MCP，保留 Skill。Codex、Antigravity 和 OpenCode 使用配置开关。Claude Code 和 Cursor 会把服务条目暂存到本机安装记录，启用时恢复。暂存期间请保留安装记录。项目级禁用和组织策略仍由客户端管理。
- 启动命令、参数或服务类型不匹配、安装记录丢失、Skill 被修改时，面板会说明原因。确认修复后会备份并重建本插件的条目、技能和安装记录。若同名内容由其他工具管理，请先核对用途。
- 空白配置文件可直接接入。若整个文件无法解析，按提示检查对应路径并点击「重新检查」。插件不会重置整个文件。

## 从带目录白名单的插件升级

本版不再使用旧配置中的 `roots`。客户端可以为每个任务指定任意已存在的绝对目录。升级前请确认接入的客户端可信，并在 DSH 中核对文件访问权限。

## DSH 升级后

插件只声明最低版本。若升级到 rc.3 后仍提示只支持 rc.2，请确认 DSH 加载的插件来源。本地目录安装请重载更新后的插件，旧压缩包安装请换用重新打包的版本。仅更新客户端配置不会改变 DSH 读取的插件声明。重启代理后运行 `node build/cli.js doctor`，确认连接和工具可用。

## 诊断

| 结果 | 下一步 |
| --- | --- |
| 配置和 Skill 校验通过、认证通过、STDIO 工具发现通过 | 已验证磁盘文件、连接和十一个工具。仍需在新会话确认加载情况。 |
| 未发现实例、连接信息过期 | 启动 DSH，确认此版本插件已启用，必要时重载。 |
| 多个实例 | 先用 `doctor --port 47821` 核对目标，再用 `update --port 47821` 保存选择。 |
| 端口占用、认证失败或协议不兼容 | 检查 DSH 插件设置和版本，检查端口目录和令牌权限。不要粘贴令牌。 |
| 代理入口缺失、不可读或已变化 | 核对插件安装位置，确认在正确的插件目录中运行诊断。符号链接指向同一入口时无需更新。 |
| 已注册的 Node 缺失或不可执行 | 恢复对应 Node，或在插件页更新接入。DSH 自带的 Node 和终端 Node 可以不同。 |
| Skill 有新版本 | 从目标插件版本执行 `update <客户端>`，同步技能文件。 |
| 安装锁仍存在 | 先确认没有安装进程，再核对配置、Skill 和备份，处理异常退出留下的安装锁。 |

## 更新与卸载

更新可信来源的代码后重新执行 `npm ci`、`npm run build`，重载 DSH 插件，再运行以下命令。更新只同步当前本地版本。

```sh
node build/cli.js update codex
node build/cli.js doctor codex
```

卸载时使用安装时相同的用户和配置目录，在移走仓库之前执行以下命令，然后重启目标客户端。

```sh
node build/cli.js uninstall codex
```

卸载仅移除托管的 MCP 段、Skill 及安装记录。保留其他配置、备份、DSH 插件、令牌和会话历史。写入失败时安装器会尝试回滚。若回滚异常，停止重试，按输出路径对比备份和现有文件，仅恢复受影响的配置段、Skill 和对应的安装记录。

## 可选的真实任务

只有在允许消耗 DSH 模型额度并确认数据范围后，才按 [使用指南中的验收流程](GUIDE.md#验收流程) 使用无敏感数据的临时目录派发任务。取消等待不会停止任务，断线后先查 `dsh_list`。
