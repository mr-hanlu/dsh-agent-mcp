import { Questions, matchesLegacyQuestion, type Answers } from './questions.js'
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import {
  DEFAULT_TITLE, publicRecord, readHistory, removeHistory, writeHistory,
  type HistoryRecord, type Selection, type StoredTask
} from './history.js'

type Reasoning = { efforts: { id: string; name: string }[]; defaultEffort?: string }
type Message = { source: { kind: string; rpcId?: string } }
type Event =
  | { type: 'user/message'; data: Message }
  | { type: 'tool/call'; data: { name: string; callId: string; arguments: string } }
  | { type: 'tool/result'; data: { message: { toolCallId: string } } }
  | { type: 'turn/start'; data: { turn: number } }
  | { type: 'turn/end'; data: { turn: number; reason: { kind: string } } }
  | { type: 'assistant/message'; data: {
      turn: number; interrupted?: boolean
      message: { content: { type: string; text?: string }[] }
    } }

type Agent = {
  session: { id: string; seq: number; snapshotEvents(offset: number): Event[] }
  model: { select(selection: Selection): void; current(): Selection | undefined }
}
type Address = { sessionId: string }
export type QuestionRequest = {
  agent?: Agent; signal?: AbortSignal; questions: unknown; wait?: { callId?: string }
}
export interface Host {
  llm: {
    listProviders(): { id: string }[]
    listModels(provider: string): Promise<{ id: string; name: string }[]>
    isModelInCatalog(provider: string, model: string): Promise<boolean>
    resolveModelInfo?(provider: string, model: string): Promise<unknown>
    resolveCallConfig(selection: Selection): Promise<unknown>
  }
  sessionController: {
    create(request: { cwd: string }): Promise<Address>
    resolveAgent(id: string): Promise<{ agent: Agent } | { error: Error }>
    prompt(request: Address & {
      requestId: string; mode: 'queue'; content: { type: 'text'; text: string }[]
    }, signal: AbortSignal): Promise<{ accepted: boolean }>
    wait(request: Address & { afterSeq: number; timeoutMs: number; maxMessages: number },
      signal: AbortSignal): Promise<{ reason: string; state: { cursor: number; queue?: unknown[]; pendingInput?: unknown[] } }>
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

// Unlike outcome, an append must also reject anything that happened after the
// turn ended. Another user or retry input means this session has moved on.
function finishedTurn(events: Event[], id: string): { status: string } | undefined {
  // Only one complete turn may have occurred since the recorded offset.
  const boundaries = events.filter(e => e.type === 'turn/start' || e.type === 'turn/end')
  if (boundaries.length !== 2 || boundaries[0].type !== 'turn/start' || boundaries[1].type !== 'turn/end')
    return undefined
  const inputs = events.filter(e => e.type === 'user/message' &&
    (e.data.source.rpcId === id || ['user', 'retry'].includes(e.data.source.kind)))
  if (inputs.length !== 1) return undefined
  const result = outcome(events, id)
  if (!result || result.status === 'ambiguous') return undefined
  return { status: result.status }
}

function publicReasoning(info: unknown): Reasoning | undefined {
  if (!info || typeof info !== 'object') return undefined
  const source = (info as { reasoning?: unknown }).reasoning
  if (!source || typeof source !== 'object') return undefined
  const raw = (source as { efforts?: unknown }).efforts
  if (!Array.isArray(raw)) return undefined
  const efforts = raw.flatMap(effort => {
    if (!effort || typeof effort !== 'object') return []
    const { id, name } = effort as { id?: unknown; name?: unknown }
    return typeof id === 'string' ? [{ id, name: typeof name === 'string' ? name : id }] : []
  })
  const defaultEffort = (source as { defaultEffort?: unknown }).defaultEffort
  return { efforts, ...(typeof defaultEffort === 'string' ? { defaultEffort } : {}) }
}

function resolvedEffort(config: unknown): string | undefined {
  if (!config || typeof config !== 'object') return undefined
  const effort = (config as { reasoningEffort?: unknown }).reasoningEffort
  return typeof effort === 'string' && effort ? effort : undefined
}

function within(root: string, path: string) {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

type Task = StoredTask
type Settings = {
  limit: number
  defaultProvider?: string
  defaultModel?: string
  defaultReasoningEffort?: string
  allowOverride?: boolean
}
export type BoardRow = HistoryRecord & { project: string; runCount: number; awaitingAgent?: boolean }
export type BoardSession = BoardRow & { runs: HistoryRecord[] }
export class Sessions {
  private questions = new Questions()
  private active = new Set<string>()
  private tasks = new Map<string, Task>()
  private records = new Map<string, Task>()
  private sending = new Set<string>()
  private creating = 0
  private lastCreated = 0
  constructor(private host: Host, private settings: () => Settings, private historyDir?: string) {}

  async models() {
    const { llm } = this.host
    return Promise.all(llm.listProviders().map(async ({ id: provider }) => {
      try {
        const models = await llm.listModels(provider)
        return {
          provider,
          models: await Promise.all(models.map(async ({ id, name }) => {
            const entry: { model: string; name: string; reasoning?: Reasoning } = { model: id, name }
            if (typeof llm.resolveModelInfo === 'function') {
              try {
                const reasoning = publicReasoning(await llm.resolveModelInfo(provider, id))
                if (reasoning) entry.reasoning = reasoning
              } catch {}
            }
            return entry
          }))
        }
      } catch {
        return { provider, unavailable: true }
      }
    }))
  }

  list(scope?: string) {
    return Array.from(this.tasks)
      .filter(([, task]) => scope === undefined || task.project === scope)
      .map(([taskId, { model }]) => ({ taskId, model }))
  }

  history(query?: string, scope?: string): HistoryRecord[] {
    const needle = query?.trim().toLowerCase()
    const latest = new Map<string, Task>()
    for (const task of this.records.values()) {
      if (scope !== undefined && task.project !== scope) continue
      const previous = latest.get(task.sessionId)
      if (!previous || Date.parse(task.createdAt) >= Date.parse(previous.createdAt))
        latest.set(task.sessionId, task)
    }
    return Array.from(latest.values())
      .filter(task => !needle || task.title.toLowerCase().includes(needle))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(publicRecord)
  }

  private sessionRuns(sessionId: string, scope?: string) {
    const found = Array.from(this.records.values())
      .filter(task => task.sessionId === sessionId && (scope === undefined || task.project === scope))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    if (!found.length) throw new Error('Unknown delegation')
    return found
  }

  session(sessionId: string, scope?: string): HistoryRecord & { runs: HistoryRecord[] } {
    const found = this.sessionRuns(sessionId, scope)
    const latest = found[found.length - 1]
    return { ...publicRecord(latest), runs: found.map(publicRecord) }
  }

  board(): BoardRow[]
  board(sessionId: string): BoardSession[]
  board(sessionId?: string): (BoardRow | BoardSession)[] {
    const grouped = new Map<string, Task[]>()
    for (const task of this.records.values()) {
      const found = grouped.get(task.sessionId)
      if (found) found.push(task)
      else grouped.set(task.sessionId, [task])
    }
    const rows: (BoardRow & { runs?: HistoryRecord[] })[] = []
    for (const [id, found] of grouped) {
      if (sessionId !== undefined && id !== sessionId) continue
      found.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      const latest = found[found.length - 1]
      const row: BoardRow & { runs?: HistoryRecord[] } = {
        ...publicRecord(latest), project: latest.project, runCount: found.length
      }
      if (this.questions.awaitingAgent(latest.taskId)) row.awaitingAgent = true
      if (sessionId !== undefined) row.runs = found.map(publicRecord)
      rows.push(row)
    }
    return rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  }

  private task(id: string, scope?: string) {
    const task = this.tasks.get(id)
    if (!task || (scope !== undefined && task.project !== scope)) throw new Error('Unknown delegation')
    return task
  }

  // A late wait must not overwrite a concurrent close on disk.
  private writes = new Map<string, Promise<void>>()
  private async save(task: Task) {
    const dir = this.historyDir
    if (!dir) return
    const prior = this.writes.get(task.taskId) ?? Promise.resolve()
    const write = () => writeHistory(dir, task)
    const pending = prior.then(write, write)
    this.writes.set(task.taskId, pending)
    try { await pending }
    finally {
      if (this.writes.get(task.taskId) === pending) this.writes.delete(task.taskId)
    }
  }

  private createdAt() {
    const now = Math.max(Date.now(), this.lastCreated + 1)
    this.lastCreated = now
    return new Date(now).toISOString()
  }

  private async agent(sessionId: string) {
    const found = await this.host.sessionController.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  // Reconcile unattended completions only when capacity is tight, then reserve
  // before any further await so concurrent callers cannot overcommit.
  private async reserve(signal: AbortSignal) {
    if (this.active.size + this.creating >= this.settings().limit && this.active.size) {
      await Promise.all(Array.from(this.active, async id => {
        const task = this.task(id)
        try {
          const state = await this.host.sessionController.state({ sessionId: task.sessionId }, signal)
          if (!state.running && !state.pendingInput.length && !state.queue?.length) this.active.delete(id)
        } catch (error) {
          signal.throwIfAborted()
          // A capacity check can include other projects. Never forward their errors.
          if (!(error instanceof Error && 'code' in error && error.code === 'session/not-found')) return
          task.status = 'missing'
          task.closed = true
          this.active.delete(id)
          this.tasks.delete(id)
          await this.save(task)
        }
      }))
    }
    const settings = this.settings()
    if (this.active.size + this.creating >= settings.limit) throw new Error('Parallel task limit reached')
    this.creating++
    return settings
  }

  // Persist before dispatch so a lost acknowledgement is recoverable and never resent.
  private async dispatch(task: Task, text: string, signal: AbortSignal, verify?: () => void) {
    const { sessionController } = this.host
    await this.save(task)
    this.records.set(task.taskId, task)
    let ack: { accepted: boolean }
    let sent = false
    try {
      verify?.()
      sent = true
      ack = await sessionController.prompt({
        sessionId: task.sessionId, requestId: task.taskId, mode: 'queue', content: [{ type: 'text', text }]
      }, signal)
    } catch (error) {
      if (!sent) {
        this.records.delete(task.taskId)
        if (this.historyDir) await removeHistory(this.historyDir, task.taskId).catch(() => {})
        throw error
      }
      this.tasks.set(task.taskId, task)
      this.active.add(task.taskId)
      throw error
    }
    if (!ack.accepted) {
      this.records.delete(task.taskId)
      if (this.historyDir) await removeHistory(this.historyDir, task.taskId).catch(() => {})
      throw new Error('Prompt rejected')
    }
    task.status = 'accepted'
    this.tasks.set(task.taskId, task)
    try {
      await this.save(task)
    } finally {
      this.active.add(task.taskId)
    }
    return { taskId: task.taskId, sessionId: task.sessionId, model: task.model, status: 'accepted' }
  }

  async spawn(path: string, text: string, selection: Selection | undefined, signal: AbortSignal,
    scope?: string, title?: string) {
    const settings = await this.reserve(signal)
    try {
      if (selection && settings.allowOverride === false) throw new Error('Model override disabled. Omit selection.')
      if (!selection && (settings.defaultProvider || settings.defaultModel)) {
        if (!settings.defaultProvider || !settings.defaultModel) throw new Error('Incomplete default model settings')
        selection = { provider: settings.defaultProvider, model: settings.defaultModel }
        if (settings.defaultReasoningEffort) selection.reasoningEffort = settings.defaultReasoningEffort
      }
      if (!isAbsolute(path)) throw new Error('Absolute cwd required')
      const cwd = await realpath(path)
      if (!(await stat(cwd)).isDirectory()) throw new Error('cwd must be a directory')
      if (scope !== undefined && (!isAbsolute(scope) || !within(scope, cwd)))
        throw new Error('cwd must be inside project')
      const project = scope ?? cwd
      const { llm, sessionController } = this.host
      let effort: string | undefined
      if (selection) {
        if (!await llm.isModelInCatalog(selection.provider, selection.model)) throw new Error('Unknown model')
        effort = resolvedEffort(await llm.resolveCallConfig(selection))
      }
      signal.throwIfAborted()
      const { sessionId } = await sessionController.create({ cwd })
      const agent = await this.agent(sessionId)
      // sessionController.selectModel also writes the user's default.
      if (selection) agent.model.select(selection)
      const current = agent.model.current()
      if (!current || (selection && (selection.provider !== current.provider || selection.model !== current.model)))
        throw new Error('No matching DSH session model')
      const model: Selection = { provider: current.provider, model: current.model }
      const actual = effort ?? current.reasoningEffort
        ?? (selection ? undefined : resolvedEffort(await llm.resolveCallConfig(current)))
      if (actual) model.reasoningEffort = actual
      const taskId = randomUUID()
      const offset = agent.session.seq
      const task: Task = {
        version: 1, taskId, sessionId, title: title?.trim() || DEFAULT_TITLE, cwd, project,
        model, offset, createdAt: this.createdAt(), status: 'unconfirmed', closed: false
      }
      return await this.dispatch(task, text, signal)
    } finally {
      this.creating--
    }
  }

  async send(sessionId: string, text: string, signal: AbortSignal, scope: string) {
    signal.throwIfAborted()
    const runs = this.sessionRuns(sessionId, scope)
    const previous = runs[runs.length - 1]
    if (this.sending.has(sessionId)) throw new Error('Session is busy')
    this.sending.add(sessionId)
    try {
      if (!isAbsolute(scope) || !within(scope, previous.cwd)) throw new Error('cwd must be inside project')
      const cwd = await realpath(previous.cwd)
      if (cwd !== previous.cwd) throw new Error('Delegation cwd changed')
      if (!(await stat(cwd)).isDirectory()) throw new Error('cwd must be a directory')
      signal.throwIfAborted()
      const state = await this.host.sessionController.state({ sessionId }, signal)
      if (state.running || state.pendingInput?.length || state.queue?.length)
        throw new Error('Session is not idle')
      signal.throwIfAborted()
      const agent = await this.agent(sessionId)
      const verify = () => {
        const result = finishedTurn(agent.session.snapshotEvents(previous.offset), previous.taskId)
        if (!result) throw new Error('Previous turn is not confirmed complete')
        return result
      }
      let result = verify()
      // The previous turn is finished, so it no longer occupies capacity even
      // when its handle was never waited on.
      this.active.delete(previous.taskId)
      const current = agent.model.current()
      if (!current) throw new Error('No matching DSH session model')
      const model: Selection = { provider: current.provider, model: current.model }
      const effort = current.reasoningEffort ?? resolvedEffort(await this.host.llm.resolveCallConfig(current))
      if (effort) model.reasoningEffort = effort
      await this.reserve(signal)
      try {
        signal.throwIfAborted()
        result = verify()
        const offset = agent.session.seq
        if (previous.status !== result.status) {
          const old = previous.status
          previous.status = result.status
          try {
            await this.save(previous)
          } catch (error) {
            previous.status = old
            throw error
          }
        }
        const taskId = randomUUID()
        const task: Task = {
          version: 1, taskId, sessionId, title: previous.title, cwd: previous.cwd,
          project: previous.project, model, offset, createdAt: this.createdAt(),
          status: 'unconfirmed', closed: false
        }
        return await this.dispatch(task, text, signal, () => {
          signal.throwIfAborted()
          const checked = verify()
          if (agent.session.seq !== offset || checked.status !== result.status)
            throw new Error('Session changed during send')
        })
      } finally {
        this.creating--
      }
    } finally {
      this.sending.delete(sessionId)
    }
  }

  onQuestion(request: QuestionRequest, next: () => Promise<unknown>) {
    const session = request.agent?.session
    if (!session) return next()
    const task = [...this.records.values()].findLast(item => item.sessionId === session.id && !item.closed)
    if (!task) return next()
    const current = () => {
      if (task.closed) return false
      const events = session.snapshotEvents(task.offset)
      if (!request.wait?.callId) {
        const calls = new Map<string, string>()
        for (const e of events) {
          if (e.type === 'tool/call' && e.data.name === 'ask_user_question')
            calls.set(e.data.callId, e.data.arguments)
          if (e.type === 'tool/result') calls.delete(e.data.message.toolCallId)
        }
        if (calls.size !== 1 || !matchesLegacyQuestion([...calls.values()][0], request.questions)) return false
      }
      const inputs = events.filter(e => e.type === 'user/message')
      return events.filter(e => e.type === 'turn/start').length === 1 &&
        !events.some(e => e.type === 'turn/end') && inputs.length === 1 &&
        inputs[0].data.source.rpcId === task.taskId
    }
    return this.questions.handle(task.taskId, request, current, next)
  }

  private async promptFor(task: Task, signal: AbortSignal, claim = false) {
    if (!this.questions.prompt(task.taskId)) return
    const state = await this.host.sessionController.state({ sessionId: task.sessionId }, signal)
    signal.throwIfAborted()
    if (!state.running || state.queue?.length || state.pendingInput.length !== 1 ||
        state.pendingInput[0] !== 'question') return
    return this.questions.prompt(task.taskId, claim)
  }

  async respond(id: string, requestId: string, answers: Answers | undefined,
    signal: AbortSignal, scope?: string) {
    const task = this.task(id, scope)
    const prompt = await this.promptFor(task, signal)
    if (!prompt || prompt.requestId !== requestId) throw new Error('Question unavailable. Wait again.')
    return this.questions.respond(id, requestId, answers)
  }

  async wait(id: string, timeoutMs: number, signal: AbortSignal, scope?: string) {
    const task = this.task(id, scope)
    const { sessionId, offset } = task
    const { reason, state } = await this.host.sessionController.wait({
      sessionId, afterSeq: offset - 1, timeoutMs, maxMessages: 1
    }, signal)
    if (reason === 'input-required') {
      const prompt = await this.promptFor(task, signal, true)
      if (prompt) return { status: reason, kind: 'question', ...prompt }
      return { status: reason, kind: state?.pendingInput?.includes('approval') ? 'approval' : 'desktop' }
    }
    if (reason !== 'idle') return { status: reason }
    if (!state.queue?.length) this.active.delete(id)
    const agent = await this.agent(sessionId)
    const events = agent.session.snapshotEvents(offset).slice(0, state.cursor + 1 - offset)
    const result = outcome(events, id) ?? { status: 'unconfirmed' }
    if (task.status !== result.status) {
      const previous = task.status
      task.status = result.status
      try {
        await this.save(task)
      } catch (error) {
        task.status = previous
        throw error
      }
    }
    return result
  }

  async cancel(id: string, scope?: string) {
    const { sessionId, offset } = this.task(id, scope)
    const agent = await this.agent(sessionId)
    const events = agent.session.snapshotEvents(offset)
    const inputs = events.filter(e => e.type === 'user/message' && ['user', 'retry'].includes(e.data.source.kind))
    if (inputs.length !== 1 || !events.some(e => e.type === 'user/message' && e.data.source.rpcId === id)
      || outcome(events, id))
      throw new Error('No unambiguous active turn to cancel')
    await this.host.sessionController.cancel({ sessionId })
    return { status: 'cancel-requested' }
  }

  async close(id: string, signal: AbortSignal, scope?: string) {
    const task = this.task(id, scope)
    const { sessionId } = task
    const { reason, state } = await this.host.sessionController.wait({ sessionId, afterSeq: -1, maxMessages: 1, timeoutMs: 1000 }, signal)
    if (reason !== 'idle' || state.queue?.length) throw new Error('Session is still active')
    task.closed = true
    try {
      await this.save(task)
    } catch (error) {
      task.closed = false
      throw error
    }
    this.active.delete(id)
    this.tasks.delete(id)
    return { status: 'closed' }
  }

  async restore() {
    if (!this.historyDir) return
    const records = await readHistory(this.historyDir)
    records.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    const uncertain = new Set(['accepted', 'unconfirmed', 'timeout', 'input-required', 'cancel-requested'])
    for (const record of records) {
      this.lastCreated = Math.max(this.lastCreated, Date.parse(record.createdAt))
      if (this.records.has(record.taskId)) continue
      const task: Task = { ...record }
      if (!task.closed && uncertain.has(task.status)) {
        task.status = 'unconfirmed'
      }
      this.records.set(task.taskId, task)
      if (!task.closed) {
        this.tasks.set(task.taskId, task)
        if (task.status === 'unconfirmed') this.active.add(task.taskId)
      }
    }
  }
}
