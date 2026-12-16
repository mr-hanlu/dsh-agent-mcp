import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

type Selection = { provider: string; model: string; reasoningEffort?: string }
type Message = { source: { kind: string; rpcId?: string } }
type Event =
  | { type: 'user/message'; data: Message }
  | { type: 'turn/start'; data: { turn: number } }
  | { type: 'turn/end'; data: { turn: number; reason: { kind: string } } }
  | { type: 'assistant/message'; data: {
      turn: number; interrupted?: boolean
      message: { content: { type: string; text?: string }[] }
    } }

type Agent = {
  session: { seq: number; snapshotEvents(offset: number): Event[] }
  model: { select(selection: Selection): void; current(): Selection | undefined }
}
type Address = { sessionId: string }
export interface Host {
  llm: {
    listProviders(): { id: string }[]
    listModels(provider: string): Promise<{ id: string; name: string }[]>
    isModelInCatalog(provider: string, model: string): Promise<boolean>
    resolveCallConfig(selection: Selection): Promise<unknown>
  }
  sessionController: {
    create(request: { cwd: string }): Promise<Address>
    resolveAgent(id: string): Promise<{ agent: Agent } | { error: Error }>
    prompt(request: Address & {
      requestId: string; mode: 'queue'; content: { type: 'text'; text: string }[]
    }, signal: AbortSignal): Promise<{ accepted: boolean }>
    wait(request: Address & { afterSeq: number; timeoutMs: number; maxMessages: number },
      signal: AbortSignal): Promise<{ reason: string; state: { cursor: number; queue?: unknown[] } }>
    state(request: Address, signal: AbortSignal): Promise<{
      running: boolean; queue: unknown[] | null; pendingInput: unknown[]
    }>
    cancel(request: Address): Promise<unknown>
  }
}

// Only disclose a completed turn with exactly one caller input. A GUI follow-up
// may have finished before the client starts waiting.
export function outcome(events: Event[], id: string) {
  let turn: number | undefined
  let ours = false
  let mixed = false
  let text = ''
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        if (ours) return { status: 'ambiguous' }
        turn = event.data.turn
        mixed = false
        break
      case 'user/message':
        if (event.data.source.rpcId === id) ours = true
        else if (['user', 'retry'].includes(event.data.source.kind)) mixed = true
        break
      case 'assistant/message':
        if (ours && event.data.turn === turn && !event.data.interrupted) {
          text = event.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
        }
        break
      case 'turn/end':
        if (!ours) break
        if (mixed || event.data.turn !== turn) return { status: 'ambiguous' }
        const status = event.data.reason.kind
        if (status !== 'completed') return { status }
        return { status, text: text.slice(0, 12000), truncated: text.length > 12000 }
    }
  }
  return undefined
}

type Task = Address & { offset: number; model?: Selection }
type Settings = {
  roots: readonly string[]
  limit: number
  defaultProvider?: string
  defaultModel?: string
  allowOverride?: boolean
}
export class Sessions {
  private active = new Set<string>()
  private tasks = new Map<string, Task>()
  private creating = 0
  constructor(private host: Host, private settings: () => Settings) {}

  async models() {
    const { llm } = this.host
    return Promise.all(llm.listProviders().map(async ({ id: provider }) => {
      try {
        const models = await llm.listModels(provider)
        return { provider, models: models.map(({ id, name }) => ({ model: id, name })) }
      } catch {
        return { provider, unavailable: true }
      }
    }))
  }

  list() {
    return Array.from(this.tasks, ([taskId, { model }]) => ({ taskId, model }))
  }

  private task(id: string) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('Unknown delegation')
    return task
  }

  private async agent(sessionId: string) {
    const found = await this.host.sessionController.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  async spawn(path: string, text: string, selection: Selection | undefined, signal: AbortSignal) {
    // Reconcile unattended completions only when capacity is tight. Reserve
    // synchronously after the await, including other in-flight creations.
    if (this.active.size + this.creating >= this.settings().limit && this.active.size) {
      await Promise.all(Array.from(this.active, async id => {
        const { sessionId } = this.task(id)
        const state = await this.host.sessionController.state({ sessionId }, signal)
        if (!state.running && !state.pendingInput.length && !state.queue?.length) this.active.delete(id)
      }))
    }
    const settings = this.settings()
    if (this.active.size + this.creating >= settings.limit) throw new Error('Parallel task limit reached')
    if (selection && settings.allowOverride === false) throw new Error('Model override disabled. Omit selection.')
    if (!selection && (settings.defaultProvider || settings.defaultModel)) {
      if (!settings.defaultProvider || !settings.defaultModel) throw new Error('Incomplete default model settings')
      selection = { provider: settings.defaultProvider, model: settings.defaultModel }
    }
    this.creating++
    try {
      if (!isAbsolute(path)) throw new Error('Absolute cwd required')
      const cwd = await realpath(path)
      if (!settings.roots.every(isAbsolute)) throw new Error('Expected absolute project roots')
      const roots = await Promise.all(settings.roots.map(root => realpath(root)))
      if (roots.length && !roots.some(root => {
        const rel = relative(root, cwd)
        return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
      })) throw new Error('cwd is outside the allowed roots')
      if (!(await stat(cwd)).isDirectory()) throw new Error('cwd must be a directory')
      const { llm, sessionController } = this.host
      if (selection) {
        if (!await llm.isModelInCatalog(selection.provider, selection.model)) throw new Error('Unknown model')
        await llm.resolveCallConfig(selection)
      }
      signal.throwIfAborted()
      const { sessionId } = await sessionController.create({ cwd })
      const agent = await this.agent(sessionId)
      // sessionController.selectModel also writes the user's default.
      if (selection) agent.model.select(selection)
      const model = agent.model.current()
      if (!model || (selection && (selection.provider !== model.provider || selection.model !== model.model)))
        throw new Error('No matching DSH session model')
      const taskId = randomUUID()
      const offset = agent.session.seq
      const ack = await sessionController.prompt({
        sessionId, requestId: taskId, mode: 'queue', content: [{ type: 'text', text }]
      }, signal)
      if (!ack.accepted) throw new Error('Prompt rejected')
      this.active.add(taskId)
      this.tasks.set(taskId, { sessionId, offset, model })
      return { taskId, model, status: 'accepted' }
    } finally {
      this.creating--
    }
  }

  async wait(id: string, timeoutMs: number, signal: AbortSignal) {
    const { sessionId, offset } = this.task(id)
    const { reason, state } = await this.host.sessionController.wait({
      sessionId, afterSeq: offset - 1, timeoutMs, maxMessages: 1
    }, signal)
    if (reason !== 'idle') return { status: reason }
    if (!state.queue?.length) this.active.delete(id)
    const agent = await this.agent(sessionId)
    const events = agent.session.snapshotEvents(offset).slice(0, state.cursor + 1 - offset)
    return outcome(events, id) ?? { status: 'unconfirmed' }
  }

  async cancel(id: string) {
    const { sessionId, offset } = this.task(id)
    const agent = await this.agent(sessionId)
    const events = agent.session.snapshotEvents(offset)
    const inputs = events.filter(e => e.type === 'user/message' && ['user', 'retry'].includes(e.data.source.kind))
    if (inputs.length !== 1 || !events.some(e => e.type === 'user/message' && e.data.source.rpcId === id)
      || outcome(events, id))
      throw new Error('No unambiguous active turn to cancel')
    await this.host.sessionController.cancel({ sessionId })
    return { status: 'cancel-requested' }
  }

  async close(id: string, signal: AbortSignal) {
    const { sessionId } = this.task(id)
    const { reason, state } = await this.host.sessionController.wait({ sessionId, afterSeq: -1, maxMessages: 1, timeoutMs: 1000 }, signal)
    if (reason !== 'idle' || state.queue?.length) throw new Error('Session is still active')
    this.active.delete(id)
    this.tasks.delete(id)
    return { status: 'closed' }
  }
}
