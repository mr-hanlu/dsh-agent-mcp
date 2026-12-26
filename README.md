![DSH Agent MCP connects Claude Code, Codex, Cursor, OpenCode, and Antigravity to local DSH sessions.](docs/images/banner.svg)

<p align="center"><strong>Work in parallel. Review the results in one chat.</strong></p>
<p align="center">English · <a href="README.zh-CN.md">简体中文</a>　｜　<a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="GUIDE.md">Guide (中文)</a> · <a href="CHANGELOG.md">Changelog (中文)</a></p>

**DSH Agent MCP** is a desktop plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). From **Claude Code, Codex, Cursor, OpenCode, or Antigravity**, your assistant can delegate parts of a task to independent DSH sessions on your machine. Your assistant coordinates the work and checks the results. You can open any session in DSH to follow progress, add context, or stop the task.

## What should you delegate?

| Your goal | DSH handles | Your assistant handles |
| --- | --- | --- |
| Fix a filter crash | Write regression tests in the test file | Fix the filter and check test coverage |
| Review a diff | Check error handling and missing tests in separate sessions | Reproduce findings, remove duplicates, and rank severity |
| Migrate an API | List call sites by module and flag gaps in coverage | Assess compatibility risks and plan the migration order |

Each session keeps its own context. If a test misses an edge case, your assistant can return to the session that wrote it and build on what it already learned.

## Quick start

You'll need **DSH Desktop ≥ 0.3.0-rc.2** and one of the clients above. Check that you can chat in DSH. The plugin reuses your existing DSH models and permissions. No extra model API key is required.

> **Already using [Codex Delegate](https://github.com/mr-hanlu/codex-delegate)?** Enable only one delegation tool per assistant to avoid sending the same task twice. [Compare the two projects](#related-project).

**Ask your assistant to install the plugin** from the client you want to connect.

```text
Follow https://github.com/mr-hanlu/dsh-agent-mcp/blob/main/INSTALL.md
to install DSH Agent MCP in my local DSH and connect this client.
Tell me when you need me to do something manually.
```

**Or install it in DSH.**

1. Open **Plugins → Add plugin** in the sidebar. Paste the URL below, install the plugin, and enable it. DSH downloads and builds it for you.

   ```text
   https://github.com/mr-hanlu/dsh-agent-mcp
   ```

2. Go to **Settings → DSH Agent MCP → Client integrations** and click **Connect** next to your client. This registers the user-level `dsh_agent` MCP server and installs the `dsh-delegate` skill with [delegation guidance (中文)](INSTALL.md#自动委派引导). If you connected an earlier version, click **Update**.
3. Restart your client and open a new chat in your project. Review any connection approval prompt.

<details>
<summary>View the connection settings and CLI instructions</summary>

![Client list and Connect buttons in DSH settings](docs/images/settings-client-connections.png)

First-time CLI setup requires pnpm ≥ 11.

```sh
dsh plugin --profile desktop add github:mr-hanlu/dsh-agent-mcp
```

Enable the plugin in DSH, then follow steps 2 and 3 above. See [installation instructions (中文)](INSTALL.md) for source builds, multiple instances, and removal.

</details>

**Check the connection** in a new chat.

> Call dsh_policy and tell me the default delegation policy saved in DSH. Don't start a task.

If the tool returns `balanced`, `proactive`, or `manual`, your client can reach the plugin. This check doesn't start a DSH model task. If the tool is missing, check that the chat loaded the MCP server and skill, or see [troubleshooting (中文)](INSTALL.md#诊断).

## When does your assistant delegate?

Set a default under **Delegation settings → Delegation strategy**, or switch modes directly in chat.

| Mode | Say this | How the assistant decides |
| --- | --- | --- |
| Proactive | Switch to proactive delegation. | Look for work that can be verified independently |
| Balanced (default) | Use balanced delegation. | Weigh the benefits against coordination, waiting, and review time |
| Manual | Make delegation manual. | Start or continue a task only when explicitly asked |

“Do this one yourself” applies to one task. Say “Restore the DSH default” or start a new chat to use the mode saved in DSH. Changing modes leaves active tasks running. [More chat commands (中文)](GUIDE.md#在对话中切换委派模式)

## Try it

**Start with a read-only task** in a project you know well.

> Ask DSH to find the test command in this project's README and package configuration. Have it quote the relevant lines and name the files. Don't edit files or run tests. Check its answer before reporting back.

**Review a diff in parallel** when you have uncommitted changes.

> Have two DSH sessions review my changes in parallel. One should check error handling, the other should look for missing tests. Neither should edit files. Verify each finding and list issues by severity with file names, line numbers, and reproduction steps.

**Follow up in the same session.**

> Go back to the DSH session that reviewed error handling. Ask for the smallest input that reproduces its first finding and the exact call path. Keep it read-only and verify the result.

## How it works

Suppose you send this request in Codex.

> Clearing the filter on the settings page crashes it. You fix the bug. Ask DSH to write regression tests, changing only test files. Review the diff and run the tests when you're both done.

![Codex fixes the filter while DSH writes tests. Codex spots a missing whitespace case and sends it back to the same DSH session before verifying the fix.](docs/images/workflow.svg)

**A test passed. What did it miss?** An empty string and a string of spaces can take different paths through the code. Your assistant uses [two-step review (中文)](GUIDE.md#两步验收) to check for gaps.

1. **Read the result first.** Start with each task's conclusion. Structured reports also give counts of changed files and tests that passed, failed, or didn't run.
2. **Check the evidence you need.** Request the relevant test details or evidence locations, inspect the actual code, and rerun key tests as needed. Send missing cases back to the same session. If the evidence is already sufficient, skip the second read.

## Manage delegations in DSH

Open **Delegations** in the sidebar to browse tasks by project. Select a session to read the conversation, or click the chart icon to see usage.

![Delegations grouped by project alongside token totals, sessions, runs, and usage by project. Sample data.](docs/images/delegations.png)

*The plugin's sidebar and usage panel are shown side by side with sample data.*

- **Track progress.** Search by title or path and filter for running tasks, sessions awaiting your input, or finished tasks. Finished tasks still need review.
- **Step in.** Answer a question or add context in DSH. After you speak in the session, your assistant must check what changed and get your confirmation before sending a follow-up.
- **Check usage.** Compare tokens and sessions by project and see the latest client for each session. Totals include archived sessions and manual messages. An asterisk marks incomplete token data.

## FAQ

**How many tasks can run at once?**

The default limit is 4, configurable from 1 to 32 in delegation settings. Give parallel coding tasks separate files to avoid conflicting edits.

**Which model runs the task, and whose quota does it use?**

New delegations share one default model. The plugin uses the DSH default if you haven't set one. Task complexity doesn't trigger a model switch. You can request a specific model when per-task selection is enabled. Delegated work uses that provider's quota. Planning and review still consume usage in your main client.

**Does DSH see the entire conversation with my assistant?**

A new session receives the task your assistant sends. Include relevant background, file boundaries, and acceptance criteria in the handoff. Follow-ups retain the DSH session's own context.

**Can I find a task after restarting DSH?**

If DSH restarts on the same port, you can query the original task ID. Check its status and inspect any changes before retrying work.

**How do I disconnect a client?**

Click **Disconnect** under **Client integrations**, then restart the client. The plugin removes its managed MCP entry, skill, and guidance. It keeps unrelated settings and local backups. If you edited managed content, [check for conflicts (中文)](INSTALL.md#更新与卸载) first.

## Related project

If you want independent sessions inside Codex without installing DSH, try [Codex Delegate](https://github.com/mr-hanlu/codex-delegate). Choose DSH Agent MCP to use the models configured in DSH or follow tasks from multiple clients in one sidebar.

## Permissions and data

Connect only trusted clients on a **single-user machine**. DSH may send task content and code to its configured model provider. Keep secrets and sensitive data out of delegated tasks.

The client skill applies the delegation mode. Programs calling MCP tools directly can still start tasks. Project filtering scopes task records and starting directories. DSH controls file access, commands, network access, and approvals. A read-only prompt cannot enforce a sandbox. Your assistant should independently verify changes and test results.

<details>
<summary>Transport and MCP tools</summary>

The default STDIO proxy discovers local DSH and authenticates before forwarding each request. Direct Streamable HTTP with a bearer token is also supported. The service listens on loopback only. The token cannot protect against processes that can read the same user's private files.

The proxy uses its launch directory or `DSH_PROJECT_ROOT` as the project root. Clients sharing a root share delegation records. The plugin blocks recursive delegation from delegated sessions.

| Action | MCP tools |
| --- | --- |
| Check policy and models | `dsh_policy`, `dsh_models` |
| Start a session, wait, answer questions | `dsh_spawn`, `dsh_wait`, `dsh_respond` |
| Continue, cancel, close | `dsh_send`, `dsh_cancel`, `dsh_close` |
| Inspect open tasks, history, and details | `dsh_list`, `dsh_sessions`, `dsh_session_get` |

Wait for a round using its `taskId`. Continue a session using its `sessionId`. Each follow-up gets a new `taskId`. See the [guide (中文)](GUIDE.md) for batch waiting, human intervention, and failure recovery.

</details>

## Development

Building from source requires Node.js ≥ 22.19. Run these commands from the repository root. The offline tests use a real MCP SDK client and a mock host.

```sh
npm ci
npm test
```

With an unpacked DSH runtime, you can also run contract tests.

```sh
DSH_MODULES=/path/to/dsh/node_modules node --test tests/dsh.contract.mjs tests/permissions.contract.mjs
```

## License

[MITNC-1.1](LICENSE) (MIT + No Capture). Source-available, not OSI-approved.
