// Optional offline contract test against the target local DSH runtime.
import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Sessions } from '../build/sessions.js'

const load = path => import(pathToFileURL(join(process.env.DSH_MODULES, '@deepseek-ai', path)))
const { AgentModel } = await load('dsh-agent/lib/index.js')
const api = 'dsh-api-session-controller/lib/'
const { SessionController } = await load(api + 'index.js')
const { SessionCommandController } = await load(api + 'types/commands.js')
const { StateController } = await load(api + 'types/state/controller.js')

test('DSH model projection, controller prompt admission and wait contract', async () => {
  const events = []
  const session = {
    id: 'isolated',
    get seq() { return events.length },
    inheritedEventCount: 0,
    append(type, data) { events.push({ type, data, seq: events.length }) },
    snapshotEvents: offset => events.slice(offset)
  }
  const defaults = Object.freeze({ provider: 'local', model: 'pro' })
  const model = new AgentModel(() => ({
    pending: events.findLast(e => e.type === 'model/selection')?.data ?? null, lastUsed: null
  }), session, defaults)
  const agent = {
    id: 'isolated', model, session,
    inbox: { nextStep: [], nextTurn: [] },
    followup(message) {
      assert.equal(model.current().model, 'flash')
      const turn = events.filter(e => e.type === 'turn/start').length + 1
      const text = message.content[0].text
      session.append('turn/start', { turn })
      session.append('user/message', message)
      session.append('assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok ' + text }] } })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
  }
  const ctx = {
    agents: { get: () => agent },
    fileUploads: { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) },
    attachments: { admitPromptContent: async parts => parts }
  }
  const agents = { createSession: async () => ({ agent }), resolveAgent: async () => ({ agent }) }
  const stateController = new StateController(ctx, { assistantOutput: async () => ({ records: [] }) })
  stateController.readState = async () => ({ running: false, queue: [], pendingInput: [], cursor: session.seq - 1 })
  stateController.listen = () => ({
    async *observeStates() {
      yield { state: { active: false, running: false, pendingInput: [], cursor: session.seq - 1 } }
    },
    isCurrent: () => true,
    [Symbol.dispose]() {}
  })
  const sessionController = Object.assign(Object.create(SessionController.prototype), {
    ctx, agents, commands: new SessionCommandController(ctx, agents, process.cwd()), stateController
  })
  const { LlmRuntime } = await load('dsh-llm/lib/index.js')
  const reasoning = { efforts: [{ id: 'deep', name: 'Deep' }], defaultEffort: 'deep' }
  const llm = Object.assign(Object.create(LlmRuntime.prototype), {
    registration: provider => ({
      provider: { id: provider },
      adapter: { resolveModel: async (provider, id) => ({ provider, id, name: 'Flash', reasoning, defaultMaxTokens: 4096 }) }
    }),
    isModelInCatalog: async () => true
  })
  const tasks = new Sessions({ sessionController, llm }, () => ({ limit: 1 }))
  const signal = new AbortController().signal
  const selection = { provider: 'local', model: 'flash' }
  await assert.rejects(tasks.spawn(process.cwd(), 'hello', { ...selection, reasoningEffort: 'invalid' }, signal),
    /does not support reasoning effort/)
  assert.equal(events.length, 0)
  const { taskId, model: effective } = await tasks.spawn(process.cwd(), 'hello', selection, signal)
  assert.deepEqual(effective, { ...selection, reasoningEffort: 'deep' })
  assert.equal(defaults.model, 'pro')
  const { realpath } = await import('node:fs/promises')
  const project = await realpath(process.cwd())
  assert.equal((await tasks.wait(taskId, 1000, signal)).text, 'ok hello')
  for (const text of ['review', 'repair']) {
    const run = await tasks.send(agent.id, text, signal, project)
    assert.equal(run.sessionId, agent.id)
    assert.deepEqual(run.model, effective)
    assert.equal((await tasks.wait(run.taskId, 1000, signal)).text, 'ok ' + text)
  }
  agent.followup({ source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop input' }] })
  await assert.rejects(tasks.send(agent.id, 'blocked', signal, project), /context changed/)
  const { context } = await tasks.checkContext(agent.id, project, signal)
  assert.equal(context.additionalTurns, 1)
  const confirmed = await tasks.send(agent.id, 'continue', signal, project, context.revision)
  assert.equal((await tasks.wait(confirmed.taskId, 1000, signal)).text, 'ok continue')
  const snapshot = await tasks.checkTakeover(agent.id, confirmed.taskId, project, signal)
  assert.equal(snapshot.takeover.action, 'review-changes')
  assert.equal(snapshot.takeover.facts.status, 'completed')
  assert.equal(events.filter(e => e.type === 'model/selection').length, 1)
})

test('Cordis loads the plugin and releases its listener on disposal', async () => {
  const { Context } = await load('cordis/lib/index.js')
  const { createServer } = await import('node:net')
  const { once } = await import('node:events')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const plugin = await import('../build/index.js')
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'))
  const original = process.env.HOME
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const ctx = new Context()
  ctx.provide('llm', {})
  ctx.provide('sessionController', {})
  process.env.HOME = home
  // A legacy configuration must still load after the directory filter was removed.
  const fiber = ctx.plugin(plugin, { port, roots: [process.cwd()] })
  try {
    await fiber
    const token = await plugin.loadToken(join(home, '.dsh', plugin.name, String(port)))
    const response = await fetch('http://127.0.0.1:' + port + '/health', {
      headers: { Authorization: 'Bearer ' + token }
    })
    assert.equal(await response.text(), 'ok')
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const nextPort = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const { updateVolatile } = await load('cosmokit/lib/index.js')
    const active = fiber.ctx.fiber
    updateVolatile(active.effectiveConfig.port, plugin.Config({ port: nextPort }).port)
    active.ctx.emit('loader/volatile-update', [['port']])
    const nextToken = await plugin.loadToken(join(home, '.dsh', plugin.name, String(nextPort)))
    const url = 'http://127.0.0.1:' + nextPort + '/health'
    await assert.doesNotReject(async () => {
      for (let retry = 0; retry < 30; retry++) {
        const result = await fetch(url, { headers: { Authorization: 'Bearer ' + nextToken } }).catch(() => null)
        if (result?.ok) return
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw Error('Port did not switch')
    })
  } finally {
    process.env.HOME = original
    await fiber.dispose()
  }
  probe.listen(port, '127.0.0.1')
  await once(probe, 'listening')
  probe.close()
})

test('DSH SettingsForms discovers the plugin and writes all delegation settings', async () => {
  const { SettingsForms } = await load('dsh-settings/lib/index.js')
  const { updateVolatile } = await load('cosmokit/lib/index.js')
  const { Config, name } = await import('../build/index.js')
  const effectiveConfig = Config({})
  const entry = {
    id: name, options: { id: name, config: {} },
    fiber: { uid: 1, state: 2, runtime: { Config }, effectiveConfig, ctx: {} }
  }
  const configEditor = {
    configuration: () => [{ entry, inherited: {}, override: entry.options.config }],
    entries: () => [entry],
    async edit(target, change) {
      target.options.config = change(target.options.config, {})
      const next = Config(target.options.config)
      for (const key of Object.keys(next)) updateVolatile(effectiveConfig[key], next[key])
    }
  }
  const settings = Object.assign(Object.create(SettingsForms.prototype), {
    ownerContext: { configEditor, emit() {} }, presentations: new Map(), revisions: new Map()
  })
  const [view] = settings.describe({ redactSecrets: true })
  assert.equal(view?.ns, name)
  assert.deepEqual(view.value, { limit: 4, port: 47821, defaultProvider: '', defaultModel: '', defaultReasoningEffort: '', allowOverride: true })
  const changed = { limit: 2, port: 47822, defaultProvider: 'local', defaultModel: 'flash', defaultReasoningEffort: 'deep', allowOverride: false }
  await settings.mutate(name, Object.entries(changed).map(([key, value]) =>
    ({ op: 'set', path: [key], value })), view.revision)
  assert.deepEqual(settings.describe()[0].value, changed)
})

test('DSH gateway manages MCP and Skill only for the owner', async t => {
  const { Context } = await load('cordis/lib/index.js')
  const { TypertRegistry } = await load('dsh-typert-registry/lib/index.js')
  const { TypertGatewayService } = await load('dsh-api-gateway/lib/index.js')
  const { registerManagement } = await import('../build/management.js')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const home = await mkdtemp(join(tmpdir(), 'dsh-owner-'))
  const previous = { ...process.env }
  process.env.HOME = process.env.USERPROFILE = home
  process.env.CODEX_HOME = join(home, '.codex')
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  t.after(async () => { process.env = previous; await rm(home, { recursive: true, force: true }) })
  const ctx = new Context()
  new TypertRegistry(ctx)
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  const gateway = new TypertGatewayService(ctx, TypertGatewayService.Config({}))
  const reads = []
  const tasks = { board(sessionId) {
    reads.push(sessionId)
    return sessionId && sessionId !== 'owned' ? [] : [{ sessionId: 'owned', runCount: 2 }]
  } }
  await ctx.inject(['typert'], scope => registerManagement(scope, tasks))
  const signal = new AbortController().signal
  const call = (action, kind = 'owner', client = 'cursor') => gateway.invokeRpc(
    'dshAgentClients/execute', { args: { action, client } }, signal, { signal, principal: { kind } })
  assert.equal(gateway.claimsEndpoint('dshAgentClients/execute'), true)
  assert.equal((await call('setup', 'guest')).ok, false)
  assert.equal((await call('board', 'guest', '')).ok, false)
  assert.deepEqual(reads, [])
  for (const target of ['', 'owned', 'ordinary-gui']) {
    const result = await call('board', 'owner', target)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.value.rows, target === 'ordinary-gui' ? [] : [{ sessionId: 'owned', runCount: 2 }])
  }
  assert.deepEqual(reads, [undefined, 'owned', 'ordinary-gui'])
  const status = await call('status')
  assert.equal(status.ok, true, JSON.stringify(status))
  assert.equal(status.value.clients.length, 5)
  const row = async action => (await call(action)).value.clients.find(c => c.id === 'cursor')
  assert.equal((await row('status')).skill, 'missing')
  assert.equal((await row('setup')).mcp, 'ready')
  assert.equal((await row('update')).skill, 'ready')
  assert.equal((await row('uninstall')).mcp, 'missing')
})

test('DSH question waterfall keeps the desktop card live until the MCP answer wins', async () => {
  const { Context } = await load('cordis/lib/index.js')
  const { UserQuestionService } = await load('dsh-user-questions/lib/index.js')
  const { TypertRegistry } = await load('dsh-typert-registry/lib/index.js')
  const { TypertGatewayService } = await load('dsh-api-gateway/lib/index.js')
  const remotes = await load('dsh-api-remotes/lib/index.js')
  const ctx = new Context()
  new TypertRegistry(ctx)
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  const gateway = new TypertGatewayService(ctx, TypertGatewayService.Config({}))
  const remoteFiber = ctx.plugin(remotes)
  await remoteFiber
  const events = []
  const agent = {
    ctx, id: 'owned', session: { id: 'owned', header: {}, seq: 0, snapshotEvents: () => events },
    model: { current: () => ({ provider: 'local', model: 'test' }) }
  }
  ctx.provide('agents', { get: () => agent })
  const questions = Object.assign(Object.create(UserQuestionService.prototype), { ctx })
  const state = () => ({
    running: true, queue: [], pendingInput: gateway.getPendingRemoteEvents().map(() => 'question')
  })
  const tasks = new Sessions({
    llm: { resolveCallConfig: async () => ({}) },
    sessionController: {
      create: async () => ({ sessionId: agent.id }),
      resolveAgent: async () => ({ agent }),
      prompt: async ({ requestId }) => {
        events.push({ type: 'turn/start', data: { turn: 1 } },
          { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
        return { accepted: true }
      },
      state, wait: async () => ({ reason: 'input-required', state: state() })
    }
  }, () => ({ limit: 1 }))
  ctx.on('user-questions/request', (request, next) => tasks.onQuestion(request, next),
    { global: true, prepend: true })
  const controller = new AbortController()
  const { signal } = controller
  const { taskId } = await tasks.spawn(process.cwd(), 'test', undefined, signal)
  try {
    const batch = [{ id: 'one', question: 'Format?' }]
    events.push({ type: 'tool/call', data: { name: 'ask_user_question', callId: 'call',
      arguments: JSON.stringify({ questions: batch }) } })
    const result = questions.ask({ agent, signal, questions: batch })
    result.catch(() => {})
    await new Promise(setImmediate)
    assert.equal(gateway.getPendingRemoteEvents().length, 1)
    const prompt = await tasks.wait(taskId, 100, signal)
    assert.equal(prompt.kind, 'question')
    const answers = [{ id: 'one', selected: [], custom: 'JSON' }]
    await tasks.respond(taskId, prompt.requestId, answers, signal)
    assert.deepEqual(await result, { answers })
    assert.equal(signal.aborted, false)
    assert.equal(gateway.getPendingRemoteEvents().length, 0)
  } finally {
    controller.abort()
    await remoteFiber.dispose()
  }
})

test('native ToolsService denies delegated MCP calls only while the guard is installed', async () => {
  const { Context } = await load('cordis/lib/index.js')
  const { ToolsService } = await load('dsh-tools/lib/index.js')
  const { registerRecursionGuard, delegationDescriptions } = await import('../build/recursion.js')
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {} })
  const tools = new ToolsService(ctx)
  const root = { ctx, id: 'root', session: { id: 'root' } }
  ctx.provide('agents', { get: id => id === root.id ? root : undefined })
  const scope = ctx.inject(['tools', 'agents'], layer => registerRecursionGuard(layer, {
    isDelegatedTurn: session => session.id === 'root'
  }))
  await scope
  const exec = { name: 'mcp__dsh_agent__dsh_send', definition: { description: delegationDescriptions.dsh_send },
    agent: { ctx, id: 'child', session: { id: 'child', header: { origin: 'subagent', parentSession: 'root' } } } }
  assert.match(tools.checkGuards(exec)?.reason, /不能再次委派/)
  assert.equal(tools.checkGuards({ ...exec, name: 'mcp__dsh_agent__dsh_list' }), undefined)
  await scope.dispose()
  assert.equal(tools.checkGuards(exec), undefined)
})
