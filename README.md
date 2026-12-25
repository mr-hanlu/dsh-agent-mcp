# DSH Agent MCP

**Let Claude Code, Codex, Cursor, OpenCode, and Antigravity delegate tasks to the DSH running on your machine.**

English | [简体中文](README.zh-CN.md)

[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.2-blue)
[![MCP](https://img.shields.io/badge/MCP-STDIO%20%7C%20HTTP-8A2BE2)](https://modelcontextprotocol.io/)
[![License: MITNC-1.1](https://img.shields.io/badge/license-MITNC--1.1-lightgrey)](LICENSE)

The first dispatch creates an **independent session** in DSH. Follow-up rounds continue in that same session, reusing DSH's existing model and permission settings — no second DSH instance, and no model credentials handed to the agent.

![Delegated sessions in the DSH sidebar](docs/images/delegation-sidebar.png)

## Why

Your main agent (e.g. Codex) is great at planning and reviewing, but stuffing all the reading, writing, and self-testing into one context is slow and expensive. This plugin hands independently verifiable subtasks to your local DSH:

- **Independent, traceable sessions** — each task maps to a native DSH session, browsable per project under "Delegations" in the sidebar; click to open the full conversation.
- **Continue in the same session** — `dsh_send` appends rework rounds with context preserved. Even after you chat manually in DSH, automatic continuation resumes once you confirm.
- **Reuses everything from DSH** — model selection, file access, command approval, and sandboxing stay with DSH. The plugin grants no extra permissions and needs no second API key.
- **One-click setup for five clients** — click "Connect" on the plugin page to configure MCP and install the `dsh-delegate` skill, with enable/disable/update/repair/uninstall and automatic config backups.
- **Full task lifecycle** — spawn, wait (single or batched 1–32), answer questions, cancel, close, history lookup, failure-takeover checks, and structured execution reports.
- **Usage overview** — the sidebar aggregates tokens, sessions, rounds, and per-project rankings across all projects.
- **Survives restarts** — keep querying by task ID after a DSH restart; recursive delegation is rejected automatically to prevent agent inception.

## Quick start

Requirements: Node ≥ 22.19, DSH Desktop ≥ 0.3.0-rc.2, and at least one supported client.

```sh
git clone https://github.com/mr-hanlu/dsh-agent-mcp.git && cd dsh-agent-mcp
npm ci
npm run build
```

1. On the DSH plugin page, add a local directory pointing at this repository and enable the plugin.
2. Expand "DSH Agent MCP → Client connections" and click **Connect** next to your client.
3. Restart the client, open a new conversation, and tell your main agent: "Delegate task XXX to DSH."

Or use the CLI (Codex shown; substitute the client argument for others):

```sh
node build/cli.js setup codex
node build/cli.js doctor codex   # read-only diagnostics, dispatches nothing
```

See [INSTALL.md](INSTALL.md) for details.

## Usage example

Tell your main agent:

> Delegate "fix the settings-page filter crashing on empty input" to DSH, then review its changes.

Following the `dsh-delegate` skill, the agent runs:

```js
dsh_spawn({ cwd, task: "…", title: "Fix settings filter" })  // create an independent session
dsh_wait({ taskId })                                        // wait for a result or a question
dsh_respond({ taskId, requestId, answers })                  // answer the executor's question
dsh_send({ sessionId, task: "Fix the remaining issue within the original scope" })  // rework in the same session
```

Eleven tools in total cover spawning, waiting, questions, continuation, cancellation, closing, listing, history, session details, policy, and model queries. Full walkthrough in [GUIDE.md](GUIDE.md).

## How it works

```
MCP client (Claude Code / Codex / Cursor / OpenCode / Antigravity)
   │  STDIO (recommended: auto-discovers local DSH, derives credentials)
   ▼
dsh-agent-mcp proxy ──── or direct Streamable HTTP (Bearer token)
   │  listens on 127.0.0.1 only
   ▼
Local DSH plugin ──► independent DSH session (model, permissions, approvals all from DSH)
```

- The proxy scopes projects by its launch directory (or `DSH_PROJECT_ROOT`); clients sharing a project root share delegation records.
- Every forwarded request re-authenticates; the token stays on your machine and is never given to the agent.
- The delegation index lives locally and survives DSH restarts on the same port.

## Security & trust boundary

Designed for a **single machine, single user, and trusted clients**. Only connect clients you trust:

- Project filtering controls delegation records and working directories — it is **not a security sandbox**. File access, commands, network, and approvals are all managed by DSH.
- Task content is sent to the model service DSH uses. Do not delegate tasks containing sensitive data.
- The token cannot defend against processes that can read the same user's private files.
- The plugin rejects delegation from within delegated sessions (recursion guard); the main agent remains responsible for verifying the executor's self-reported results.

See [product & security boundaries](docs/DEVELOPMENT.md#产品与安全边界).

## Documentation

| Doc | Contents |
| --- | --- |
| [INSTALL.md](INSTALL.md) | Install, connect, upgrade, diagnostics, uninstall |
| [GUIDE.md](GUIDE.md) | Full guide: policies, continuation, batch waiting, failure takeover, usage |
| [docs/DESIGN.md](docs/DESIGN.md) | Architecture and design decisions |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Development roadmap |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Task checklist and acceptance records |

> Detailed docs are currently written in Chinese.

## Development

```sh
npm test          # build + offline tests with a real MCP SDK client and a mock host
```

With an unpacked DSH runtime on your machine, you can add contract tests:

```sh
DSH_MODULES=/path/to/dsh/node_modules node --test tests/dsh.contract.mjs tests/permissions.contract.mjs
```

Pick up tasks from the [ROADMAP](docs/ROADMAP.md); run `npm test` before submitting.

## License

[MITNC-1.1 (MIT + No Capture)](LICENSE) — an MIT-based **source-available** license with a "No Capture" exclusion: AI vendors that asymmetrically restrict research capabilities on public models while keeping them internally are excluded from using this work for training, distillation, evaluation, and similar purposes. It is **not an OSI-approved open-source license**; third-party dependencies remain under their own licenses. The full terms are in [LICENSE](LICENSE); the original text is at [the-shop/mitnc](https://github.com/the-shop/mitnc).
