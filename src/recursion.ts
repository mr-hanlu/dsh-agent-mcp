import type { Sessions, DelegationSession } from './sessions.js'

// DSH preserves MCP descriptions but the user chooses the server alias.
// Match both so another server with a similarly named tool stays untouched.
export const delegationDescriptions = {
  dsh_spawn: 'Delegate an explicitly requested or otherwise suitable DSH task. Respect project data-sharing rules. Omit selection unless the user names a model. Use dsh_models to see each model’s available reasoning efforts. With a selection, reasoningEffort is optional: omit it to use that model’s default, or pass one of the efforts listed for that model. The configured plugin default reasoning effort applies only to the plugin default model when selection is omitted. Wait with taskId.',
  dsh_send: 'Append a new task to an existing delegation session in the current project. Requires an idle session and a verified prior round. If later user turns exist, check context and ask the user before continuing. Never creates a session or changes its model.'
}

type Caller = { session: DelegationSession }
type Execution = { name: string; definition?: { description?: string }; agent?: Caller }
export interface GuardContext {
  agents: { get(id: string): Caller | undefined }
  tools: { guard(check: (exec: Execution) => string | undefined): unknown }
}

export function registerRecursionGuard(ctx: GuardContext, tasks: Sessions) {
  ctx.tools.guard(({ name, definition, agent }) => {
    if (!agent || !name.startsWith('mcp__')) return
    const tool = name.endsWith('__dsh_spawn') ? 'dsh_spawn' : name.endsWith('__dsh_send') ? 'dsh_send' : undefined
    if (!tool || definition?.description !== delegationDescriptions[tool]) return

    // Inspect only live DSH ancestry. Never load another session for a guard.
    const visited = new Set<string>()
    let session: DelegationSession | undefined = agent.session
    while (session && !visited.has(session.id)) {
      if (tasks.isDelegatedTurn(session))
        return '当前轮次来自 DSH 委派，不能再次委派。请直接完成授权范围内的工作，遇阻时报告给主 Agent。'
      visited.add(session.id)
      const header: DelegationSession['header'] = session.header
      if (header?.origin !== 'subagent' || !header.parentSession) return
      session = ctx.agents.get(header.parentSession)?.session
    }
  })
}
