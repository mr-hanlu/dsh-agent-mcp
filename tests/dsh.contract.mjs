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
      assert.equal(message.content[0].text, 'hello')
      session.append('turn/start', { turn: 1 })
      session.append('user/message', message)
      session.append('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'ok' }] } })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
  }
  const ctx = {
    agents: { get: () => agent },
    fileUploads: { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) },
    attachments: { admitPromptContent: async parts => parts }
  }
  const agents = { createSession: async () => ({ agent }), resolveAgent: async () => ({ agent }) }
  const stateController = new StateController(ctx, { assistantOutput: async () => ({ records: [] }) })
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
  const llm = { isModelInCatalog: async () => true, resolveCallConfig: async () => ({}) }
  const tasks = new Sessions({ sessionController, llm }, () => ({ limit: 1 }))
  const signal = new AbortController().signal
  const { taskId } = await tasks.spawn(process.cwd(), 'hello', { provider: 'local', model: 'flash' }, signal)
  assert.equal(defaults.model, 'pro')
  assert.equal((await tasks.wait(taskId, 1000, signal)).text, 'ok')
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
  assert.deepEqual(view.value, { limit: 4, port: 47821, defaultProvider: '', defaultModel: '', allowOverride: true })
  const changed = { limit: 2, port: 47822, defaultProvider: 'local', defaultModel: 'flash', allowOverride: false }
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
  await ctx.inject(['typert'], registerManagement)
  const signal = new AbortController().signal
  const call = (action, kind = 'owner', client = 'cursor') => gateway.invokeRpc(
    'dshAgentClients/execute', { args: { action, client } }, signal, { signal, principal: { kind } })
  assert.equal(gateway.claimsEndpoint('dshAgentClients/execute'), true)
  assert.equal((await call('setup', 'guest')).ok, false)
  const status = await call('status')
  assert.equal(status.ok, true, JSON.stringify(status))
  assert.equal(status.value.clients.length, 5)
  const row = async action => (await call(action)).value.clients.find(c => c.id === 'cursor')
  assert.equal((await row('status')).skill, 'missing')
  assert.equal((await row('setup')).mcp, 'ready')
  assert.equal((await row('update')).skill, 'ready')
  assert.equal((await row('uninstall')).mcp, 'missing')
})
