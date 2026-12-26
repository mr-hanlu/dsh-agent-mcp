import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { executionReport, waitView } from '../build/report.js'
import { Sessions, outcome } from '../build/sessions.js'
import { loadToken } from '../build/index.js'
import { listen } from '../build/mcp.js'

const cwd = process.cwd()
const selection = { provider: 'test', model: 'flash' }
const signal = new AbortController().signal
const user = rpcId => ({ type: 'user/message', data: { source: { kind: 'user', rpcId } } })
function turn(id, text, kind = 'completed', turn = 1) {
  return [
    { type: 'turn/start', data: { turn } }, user(id),
    { type: 'assistant/message', data: { turn, message: { content: [
      { type: 'thinking', text: 'private' }, { type: 'text', text }
    ] } } },
    { type: 'turn/end', data: { turn, reason: { kind } } }
  ]
}

function fixture(settings = { limit: 1 }) {
  const events = []
  const calls = []
  let model = { provider: 'test', model: 'host' }
  const agent = {
    model: {
      select(value) { calls.push('select'); model = value },
      current: () => model
    },
    session: { id: 'owned', get seq() { return events.length }, snapshotEvents: offset => events.slice(offset) }
  }
  const host = {
    llm: {
      listProviders: () => [{ id: 'test', key: 'secret' }],
      listModels: async () => [{ id: 'flash', name: 'Flash', secret: 'hidden' }],
      isModelInCatalog: async (p, m) => p === 'test' && m === 'flash',
      resolveCallConfig: async () => calls.push('validate')
    },
    sessionController: {
      create: async () => { calls.push('create'); return { sessionId: 'owned' } },
      resolveAgent: async id => { assert.equal(id, 'owned'); return { agent } },
      selectModel: () => assert.fail('would change default'),
      prompt: async request => {
        assert.equal(request.sessionId, 'owned')
        assert.equal(request.mode, 'queue')
        calls.push('prompt')
        return { accepted: true }
      },
      wait: async () => ({ reason: 'idle', state: { cursor: events.length - 1 } }),
      state: async () => ({ running: false, pendingInput: [], queue: [] }),
      cancel: async () => calls.push('cancel')
    }
  }
  return { tasks: new Sessions(host, () => settings), calls, events, host, settings }
}

function checkOpenTask(rows, taskId) {
  assert.equal(rows.length, 1)
  const { createdAt, ...record } = rows[0]
  assert.ok(Number.isFinite(Date.parse(createdAt)))
  assert.deepEqual(record, {
    taskId, sessionId: 'owned', title: '未命名委派', cwd, model: selection, status: 'accepted', closed: false
  })
}

test('open tasks distinguish parallel runs with the same model without exposing prompts', async () => {
  const { host } = fixture()
  const tasks = new Sessions(host, () => ({ limit: 2 }))
  let count = 0
  host.sessionController.create = async () => ({ sessionId: 'session-' + ++count })
  host.sessionController.resolveAgent = async id => ({
    agent: { model: { select() {}, current: () => selection }, session: { id, seq: 0 } }
  })
  host.sessionController.prompt = async () => ({ accepted: true })
  host.sessionController.state = async () => ({ running: true, pendingInput: [], queue: [] })
  const project = await realpath(cwd)
  for (const title of ['检查列表', '验证安装']) {
    await tasks.spawn(join(project, 'tests'), 'private-prompt', selection, signal, project, title)
  }
  const rows = tasks.list(project)
  assert.deepEqual(rows.map(row => [row.title, row.sessionId, row.cwd]), [
    ['检查列表', 'session-1', join(project, 'tests')], ['验证安装', 'session-2', join(project, 'tests')]
  ])
  assert.notEqual(rows[0].taskId, rows[1].taskId)
  assert.ok(!JSON.stringify(rows).includes('private-prompt'))
  assert.deepEqual(tasks.list(join(project, 'src')), [])
})

test('MCP SDK client can disconnect and recover an isolated turn', async t => {
  const { tasks, calls, events, host, settings } = fixture()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-test-'))
  const token = await loadToken(dir)
  assert.equal(await loadToken(dir), token)
  assert.equal((await stat(join(dir, 'token'))).mode & 0o777, 0o600)
  const http = await listen(tasks, token, 0)
  t.after(() => http.close())
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp')
  const headers = { Authorization: 'Bearer ' + token, 'x-dsh-project': encodeURIComponent(cwd) }
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403)
  assert.equal((await fetch(new URL('/health', url), { headers })).status, 200)
  async function connect() {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
    return client
  }
  let client = await connect()
  assert.match(client.getInstructions(), /dsh-delegate/)
  assert.match(client.getInstructions(), /overrides in this chat only/)
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    assert.ok(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  const tools = (await client.listTools()).tools
  const policy = tools.find(tool => tool.name === 'dsh_policy')
  assert.equal(policy.annotations.readOnlyHint, true)
  assert.match(policy.description, /DSH default only/)
  assert.deepEqual(Object.keys(policy.inputSchema.properties ?? {}), [])
  assert.deepEqual(tools.map(t => t.name).sort(),
    ['dsh_cancel', 'dsh_close', 'dsh_list', 'dsh_models', 'dsh_policy', 'dsh_respond', 'dsh_send', 'dsh_session_get', 'dsh_sessions', 'dsh_spawn', 'dsh_wait'])
  assert.deepEqual(await call('dsh_policy'), { strategy: 'balanced' })
  settings.delegationStrategy = 'manual'
  assert.deepEqual(await call('dsh_policy'), { strategy: 'manual' })
  settings.delegationStrategy = 'proactive'
  assert.deepEqual(await call('dsh_policy'), { strategy: 'proactive' })
  assert.deepEqual(await call('dsh_models'), [{ provider: 'test', models: [{ model: 'flash', name: 'Flash' }] }])
  const { taskId } = await call('dsh_spawn', { cwd, task: 'test', selection })
  assert.deepEqual(calls, ['validate', 'create', 'select', 'prompt'])
  assert.equal(tasks.board()[0].client, undefined)
  await client.close()
  client = await connect()
  t.after(() => client.close())
  checkOpenTask(await call('dsh_list'), taskId)
  events.push(...turn(taskId, 'ok').slice(0, 2))
  const wait = host.sessionController.wait
  const q = await ordinaryQuestion(tasks, host)
  const prompt = await call('dsh_wait', { taskId })
  assert.equal(prompt.kind, 'question')
  const [batchPrompt] = await call('dsh_wait', { taskIds: [taskId], mode: 'any', detail: 'summary' })
  assert.deepEqual(batchPrompt, { taskId, ...prompt })
  assert.equal(prompt.questions[0].question, 'Which format?')
  assert.deepEqual(await call('dsh_respond', { taskId, requestId: prompt.requestId, answers }), { status: 'answered' })
  assert.deepEqual(await q.result, { answers })
  assert.ok(q.request.signal.aborted)
  assert.ok(!q.parent.signal.aborted)
  host.sessionController.wait = wait
  events.push(...turn(taskId, 'ok').slice(2), ...turn('gui', 'private', 'completed', 2))
  assert.deepEqual(await call('dsh_wait', { taskId }), { status: 'completed', text: 'ok', truncated: false })
  await call('dsh_close', { taskId })
  assert.deepEqual(await call('dsh_list'), [])
})

test('deny unknown handles, missing directories and invalid models before creation, reserve capacity atomically', async () => {
  const { tasks, calls } = fixture()
  await assert.rejects(tasks.cancel('personal'))
  await assert.rejects(tasks.spawn(join(cwd, 'missing-' + crypto.randomUUID()), 'x', selection, signal), { code: 'ENOENT' })
  await assert.rejects(tasks.spawn(cwd, 'x', { ...selection, model: 'missing' }, signal))
  assert.deepEqual(calls, [])
  const pending = tasks.spawn(cwd, 'x', selection, signal)
  await assert.rejects(tasks.spawn(cwd, 'y', selection, signal))
  await pending
})

test('input and timeout do not finish a task, cancellation is a request', async () => {
  const { tasks, host, events } = fixture()
  const { taskId } = await tasks.spawn(cwd, 'test', selection, signal)
  for (const reason of ['timeout', 'input-required']) {
    host.sessionController.wait = async () => ({ reason })
    assert.deepEqual(await tasks.wait(taskId, 100, signal), reason === 'timeout' ? { status: reason } : { status: reason, kind: 'desktop' })
    await assert.rejects(tasks.close(taskId, signal))
  }
  await assert.rejects(tasks.cancel(taskId))
  events.push(...turn(taskId, '').slice(0, 2))
  assert.deepEqual(await tasks.cancel(taskId), { status: 'cancel-requested' })
})

test('mixed, unfinished and failed turns never leak a successful result', () => {
  const events = turn('mine', 'hidden')
  assert.equal(outcome(events.slice(0, -1), 'mine'), undefined)
  events.splice(2, 0, user('gui'))
  assert.deepEqual(outcome(events, 'mine'), { status: 'ambiguous' })
  assert.deepEqual(outcome(turn('mine', 'hidden', 'error'), 'mine'), { status: 'error' })
})

test('legacy roots do not restrict a valid cwd outside the old list', async () => {
  const { host } = fixture()
  const tasks = new Sessions(host, () => ({ roots: [cwd], limit: 1 }))
  const expected = await realpath(tmpdir())
  host.sessionController.create = async request => {
    assert.equal(request.cwd, expected)
    return { sessionId: 'owned' }
  }
  assert.equal((await tasks.spawn(tmpdir(), 'test', selection, signal)).status, 'accepted')
})

test('per-task cwd and model preference, override policy and DSH fallback', async () => {
  const { host } = fixture()
  const settings = { limit: 4, defaultProvider: 'test', defaultModel: 'flash' }
  const tasks = new Sessions(host, () => settings)
  await assert.rejects(tasks.spawn('.', 'x', undefined, signal), /Absolute/)
  await assert.rejects(tasks.spawn(join(cwd, 'package.json'), 'x', undefined, signal), /directory/)
  assert.equal((await tasks.spawn(cwd, 'x', undefined, signal)).model.model, 'flash')
  settings.defaultModel = 'unavailable'
  await assert.rejects(tasks.spawn(cwd, 'x', undefined, signal), /Unknown model/)
  assert.equal((await tasks.spawn(tmpdir(), 'x', selection, signal)).model.model, 'flash')
  settings.allowOverride = false
  await assert.rejects(tasks.spawn(cwd, 'x', selection, signal), /override disabled/)
  const fallback = new Sessions(fixture().host, () => ({ limit: 1 }))
  assert.equal((await fallback.spawn(cwd, 'x', undefined, signal)).model.model, 'host')
})

test('only ongoing work occupies capacity, including requests waiting for input', async () => {
  const { host, tasks, events } = fixture()
  const { taskId } = await tasks.spawn(cwd, 'x', selection, signal)
  const state = { running: true, queue: [], pendingInput: [] }
  host.sessionController.state = async () => state
  const run = () => tasks.spawn(cwd, 'x', selection, signal)
  await assert.rejects(run(), /Parallel/)
  state.running = false
  state.pendingInput.push('approval')
  await assert.rejects(run(), /Parallel/)
  state.pendingInput.pop()
  state.queue.push('queued')
  await assert.rejects(run(), /Parallel/)
  state.queue.pop()
  events.push(...turn(taskId, 'retained'))
  const results = await Promise.allSettled([run(), run()])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(tasks.list().length, 2)
  assert.equal((await tasks.wait(taskId, 100, signal)).text, 'retained')
})

test('STDIO proxy discovers, cancels waits and reconnects without replaying writes', { timeout: 15000 }, async t => {
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { rm } = await import('node:fs/promises')
  const { publish, directory } = await import('../build/connection.js')
  const { randomUUID } = await import('node:crypto')
  const home = await mkdtemp(join(tmpdir(), 'dsh-proxy-'))
  const old = { ...process.env }
  process.env.HOME = process.env.USERPROFILE = home
  t.after(async () => { process.env = old; await rm(home, { recursive: true, force: true }) })
  const { tasks, calls, host, events } = fixture()
  const instance = randomUUID()
  const token = 'a'.repeat(64)
  const server = await listen(tasks, token, 0, instance)
  t.after(() => { server.close(); server.closeAllConnections() })
  const port = server.address().port
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(directory(port), { recursive: true, mode: 0o700 })
  await writeFile(join(directory(port), 'token'), token, { mode: 0o600 })
  await publish(port, instance)
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), PATH: home }
  await promisify(execFile)(process.execPath, ['build/cli.js', 'setup', 'codex'], { env })
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['build/cli.js', 'doctor'], { env })
  assert.match(stdout, new RegExp('认证通过 .*:' + port))
  assert.match(stdout, /STDIO 工具发现通过/)
  assert.ok(!(stdout + stderr).includes(token))
  async function connect() {
    const client = new Client({ name: 'codex-mcp-client', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['build/cli.js', 'connect'], env }))
    t.after(() => client.close())
    return client
  }
  let client = await connect()
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
    ['dsh_cancel', 'dsh_close', 'dsh_list', 'dsh_models', 'dsh_policy', 'dsh_respond', 'dsh_send', 'dsh_session_get', 'dsh_sessions', 'dsh_spawn', 'dsh_wait'])
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
  const { taskId } = await call('dsh_spawn', { cwd, task: 'test', selection })
  assert.deepEqual(await call('dsh_policy', {}), { strategy: 'balanced' })
  assert.equal(tasks.board().length, 1)
  assert.equal(tasks.board()[0].client, 'Codex')
  await client.close()
  client = await connect()
  checkOpenTask(await call('dsh_list', {}), taskId)
  const scoped = new Client({ name: 'scoped', version: '1' })
  await scoped.connect(new StdioClientTransport({
    command: process.execPath, args: ['build/cli.js', 'connect'],
    env: { ...env, DSH_PROJECT_ROOT: join(cwd, 'tests') }
  }))
  t.after(() => scoped.close())
  const empty = await scoped.callTool({ name: 'dsh_sessions', arguments: {} })
  assert.deepEqual(JSON.parse(empty.content[0].text), [])
  const denied = await scoped.callTool({ name: 'dsh_spawn', arguments: { cwd, task: 'outside' } })
  assert.equal(denied.isError, true)

  const wait = host.sessionController.wait
  host.sessionController.wait = async ({ timeoutMs }) => {
    assert.equal(timeoutMs, 100)
    return { reason: 'timeout' }
  }
  assert.deepEqual(await call('dsh_wait', { taskId, timeoutMs: 100 }), { status: 'timeout' })
  assert.deepEqual(await call('dsh_wait', { taskIds: [taskId], timeoutMs: 100 }), [{ taskId, status: 'timeout' }])
  for (const args of [{}, { taskId, taskIds: [taskId] }, { taskIds: [] }, { taskIds: [taskId, taskId] },
    { taskId, mode: 'any' }, { taskIds: [taskId], mode: 'bad' }, { taskIds: Array(33).fill(taskId) }]) {
    assert.equal((await client.callTool({ name: 'dsh_wait', arguments: args })).isError, true)
  }
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  host.sessionController.wait = (_, signal) => {
    started.resolve()
    signal.addEventListener('abort', () => aborted.resolve())
    return aborted.promise.then(() => ({ reason: 'timeout' }))
  }
  const controller = new AbortController()
  const pending = client.callTool({ name: 'dsh_wait', arguments: { taskId } }, undefined, { signal: controller.signal })
  await started.promise
  controller.abort()
  await assert.rejects(pending)
  await aborted.promise
  host.sessionController.wait = wait
  events.push(...turn(taskId, 'ok'))
  assert.equal((await call('dsh_wait', { taskId })).text, 'ok')
  assert.equal(calls.filter(c => c === 'prompt').length, 1)

  // Lose the acknowledgement after the Host has accepted a second task.
  const prompt = host.sessionController.prompt
  host.sessionController.prompt = async (...args) => {
    const ack = await prompt(...args)
    server.closeAllConnections()
    return ack
  }
  await assert.rejects(call('dsh_spawn', { cwd, task: 'lost reply', selection }), /未自动重试/)
  assert.deepEqual((await call('dsh_list', {})).map(row => row.status), ['completed', 'accepted'])
  assert.equal(calls.filter(c => c === 'prompt').length, 2)

  // Keep the same STDIO process through a Host reload. Never send task data
  // to a replacement listener that cannot prove ownership of this port.
  async function stop(listener) {
    await new Promise(resolve => {
      listener.close(resolve)
      listener.closeAllConnections()
    })
  }
  await stop(server)
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  let posts = 0
  const unrelated = createServer((req, res) => {
    if (req.method === 'POST') posts++
    res.writeHead(401).end()
  })
  unrelated.listen(port, '127.0.0.1')
  await once(unrelated, 'listening')
  try {
    await assert.rejects(call('dsh_spawn', { cwd, task: 'private', selection }), /未发送/)
    assert.equal(posts, 0)
  } finally {
    await stop(unrelated)
  }

  const next = fixture()
  const replacement = randomUUID()
  const reloaded = await listen(next.tasks, token, port, replacement)
  t.after(() => stop(reloaded))
  await publish(port, replacement)
  const fresh = await call('dsh_spawn', { cwd, task: 'after reload', selection })
  assert.equal(fresh.status, 'accepted')
  assert.equal(next.calls.filter(c => c === 'prompt').length, 1)

  const list = next.tasks.list.bind(next.tasks)
  let reads = 0
  next.tasks.list = () => {
    if (++reads === 1) reloaded.closeAllConnections()
    return list()
  }
  checkOpenTask(await call('dsh_list', {}), fresh.taskId)
  assert.equal(reads, 2)
  next.tasks.list = () => {
    reads++
    reloaded.closeAllConnections()
    return list()
  }
  await assert.rejects(call('dsh_list', {}))
  assert.equal(reads, 4)

  // Tool errors are valid MCP responses and never warrant replay.
  next.tasks.models = async () => { reads++; throw new Error('catalog unavailable') }
  const error = await client.callTool({ name: 'dsh_models', arguments: {} })
  assert.equal(error.isError, true)
  assert.equal(reads, 5)

  next.events.push(...turn(fresh.taskId, 'initial'))
  const followup = await call('dsh_send', { sessionId: fresh.sessionId, task: 'fix' })
  assert.equal(followup.sessionId, fresh.sessionId)
  next.events.push(...turn(followup.taskId, 'fixed', 'completed', 2))
  assert.equal((await call('dsh_wait', { taskId: followup.taskId })).text, 'fixed')
  const details = await call('dsh_session_get', { sessionId: fresh.sessionId })
  assert.deepEqual(details.runs.map(r => r.taskId), [fresh.taskId, followup.taskId])
})

test('efforts come from resolved capabilities and expose only public fields', async () => {
  const { host, tasks } = fixture()
  host.llm.resolveModelInfo = async (provider, model) => {
    assert.deepEqual({ provider, model }, selection)
    return { reasoning: { efforts: [{ id: 'deep', name: 'Deep', secret: true }], defaultEffort: 'deep', private: true } }
  }
  assert.deepEqual(await tasks.models(), [{ provider: 'test', models: [{
    model: 'flash', name: 'Flash', reasoning: { efforts: [{ id: 'deep', name: 'Deep' }], defaultEffort: 'deep' }
  }] }])
})

test('plugin effort only applies to implicit plugin model, and results show effective effort', async () => {
  const { host, calls } = fixture()
  const settings = { limit: 8, defaultProvider: 'test', defaultModel: 'flash', defaultReasoningEffort: 'deep' }
  const tasks = new Sessions(host, () => settings)
  host.llm.resolveCallConfig = async config => {
    if (config.reasoningEffort === 'invalid') throw new Error('invalid effort')
    return { reasoningEffort: 'auto', ...config, secret: true }
  }
  async function check(request, expected) {
    const result = await tasks.spawn(cwd, 'x', request, signal)
    assert.deepEqual(result.model, { ...selection, reasoningEffort: expected })
    assert.deepEqual(tasks.list().at(-1).model, result.model)
    const { agent } = await host.sessionController.resolveAgent('owned')
    assert.equal(agent.model.current().reasoningEffort ?? 'auto', expected)
  }
  await check(undefined, 'deep')
  await check(selection, 'auto')
  await check({ ...selection, reasoningEffort: 'light' }, 'light')
  settings.defaultReasoningEffort = ''
  await check(undefined, 'auto')
  settings.defaultReasoningEffort = 'invalid'
  await assert.rejects(tasks.spawn(cwd, 'x', undefined, signal), /invalid effort/)
  await assert.rejects(tasks.spawn(cwd, 'x', { ...selection, reasoningEffort: 'invalid' }, signal), /invalid effort/)
  assert.equal(calls.filter(c => c === 'create').length, 4)
})

test('following DSH keeps its own effort and ignores stale plugin effort', async () => {
  const { host, calls } = fixture()
  const { agent } = await host.sessionController.resolveAgent('owned')
  const current = { provider: 'test', model: 'host', reasoningEffort: 'custom' }
  agent.model.current = () => current
  const tasks = new Sessions(host, () => ({ limit: 1, defaultReasoningEffort: 'stale' }))
  assert.deepEqual((await tasks.spawn(cwd, 'x', undefined, signal)).model, current)
  assert.ok(!calls.includes('select'))
})

test('following DSH reports the model default without changing the session', async () => {
  const { host, tasks, calls } = fixture()
  host.llm.resolveCallConfig = async request => {
    assert.deepEqual(request, { provider: 'test', model: 'host' })
    return { ...request, reasoningEffort: 'adaptive', secret: true }
  }
  const { model } = await tasks.spawn(cwd, 'x', undefined, signal)
  assert.deepEqual(model, { provider: 'test', model: 'host', reasoningEffort: 'adaptive' })
  assert.ok(!calls.includes('select'))
})

test('project history survives reload without exposing other projects, private turns or prompts', async t => {
  const { mkdir, readFile, readdir, rm, symlink, writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'dsh-history-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const a = join(root, '项目 A')
  const b = a + '-other'
  const sub = join(a, 'src')
  const dir = join(root, 'history')
  await mkdir(sub, { recursive: true })
  await mkdir(b)
  await symlink(b, join(a, 'escape'), 'dir')
  const { host, calls, events } = fixture()
  const token = 'f'.repeat(64)
  async function restart() {
    const tasks = new Sessions(host, () => ({ limit: 4 }), dir)
    await tasks.restore()
    const server = await listen(tasks, token, 0)
    t.after(() => { server.close(); server.closeAllConnections() })
    const url = new URL('http://127.0.0.1:' + server.address().port + '/mcp')
    return async project => {
      const client = new Client({ name: 'test', version: '1' })
      const headers = { Authorization: 'Bearer ' + token }
      if (project) headers['x-dsh-project'] = encodeURIComponent(project)
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
      t.after(() => client.close())
      return async (name, args = {}) => {
        const res = await client.callTool({ name, arguments: args })
        if (res.isError) throw Error(res.content[0].text)
        return JSON.parse(res.content[0].text)
      }
    }
  }
  const connect = await restart()
  const owner = await connect(a)
  const other = await connect(b)
  for (const project of [undefined, '/', 'relative']) {
    const unscoped = await connect(project)
    await assert.rejects(unscoped('dsh_list'))
  }
  for (const cwd of [b, join(a, 'escape')]) {
    await assert.rejects(owner('dsh_spawn', { cwd, task: 'private' }))
  }
  assert.ok(!calls.includes('create'))
  const { taskId, sessionId } = await owner('dsh_spawn', { cwd: sub, task: 'private-prompt', title: '修复列表' })
  assert.equal(sessionId, 'owned')
  assert.deepEqual(await other('dsh_list'), [])
  assert.deepEqual(await other('dsh_sessions', { project: a }), [])
  for (const name of ['dsh_wait', 'dsh_cancel', 'dsh_close']) {
    await assert.rejects(other(name, { taskId }), /Unknown delegation/)
  }
  await assert.rejects(other('dsh_session_get', { sessionId }))
  await assert.rejects(other('dsh_session_get', { sessionId, takeoverTaskId: taskId }), /Unknown delegation/)
  await assert.rejects(other('dsh_send', { sessionId, task: 'cross-project' }), /Unknown delegation/)
  await assert.rejects(owner('dsh_session_get', { sessionId: 'private-gui' }))
  events.push(...turn(taskId, 'private-answer'), ...turn('gui', 'manual-input', 'completed', 2))
  const file = join(dir, taskId + '.json')
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o077, 0)
    assert.equal((await stat(dir)).mode & 0o077, 0)
  }
  await writeFile(join(dir, '11111111-1111-4111-8111-111111111111.json'), '{', { mode: 0o600 })
  const again = await restart()
  const resumed = await again(a)
  const [recovered] = await resumed('dsh_list')
  assert.equal(recovered.taskId, taskId)
  assert.equal(recovered.status, 'completed')
  assert.doesNotMatch(JSON.stringify(recovered), /private-answer|manual-input/)
  assert.deepEqual(await (await again(b))('dsh_sessions'), [])
  assert.equal((await resumed('dsh_wait', { taskId })).text, 'private-answer')
  await resumed('dsh_close', { taskId })
  const final = await (await restart())(a)
  assert.deepEqual(await final('dsh_list'), [])
  assert.deepEqual(await final('dsh_sessions', { query: 'unrelated' }), [])
  const records = await final('dsh_sessions', { query: '列表' })
  assert.equal(records.length, 1)
  const row = await final('dsh_session_get', { sessionId })
  assert.equal(row.taskId, taskId)
  assert.equal(row.closed, true)
  assert.equal(row.status, 'completed')
  assert.equal(row.cwd, await realpath(sub))
  assert.equal(row.title, '修复列表')
  assert.ok(row.createdAt)
  assert.doesNotMatch(JSON.stringify([records, row]), /private-|manual-input/)
  await assert.rejects(final('dsh_send', { sessionId, task: 'after GUI' }), /context changed/)
  const { context } = await final('dsh_session_get', { sessionId, checkContext: true })
  assert.equal(context.additionalTurns, 1)
  assert.match(context.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(Object.keys(context).sort(), ['additionalTurns', 'revision'])
  await assert.rejects(other('dsh_session_get', { sessionId, checkContext: true }), /Unknown delegation/)
  await assert.rejects(other('dsh_send', { sessionId, task: 'cross', confirmContext: context.revision }), /Unknown delegation/)
  const follow = await final('dsh_send', { sessionId, task: 'private-follow', confirmContext: context.revision })
  assert.equal(follow.sessionId, sessionId)
  assert.notEqual(follow.taskId, taskId)
  events.push(...turn(follow.taskId, 'only this answer', 'completed', 3))
  assert.equal((await final('dsh_wait', { taskId: follow.taskId })).text, 'only this answer')
  await assert.rejects(final('dsh_send', { sessionId, task: 'replay', confirmContext: context.revision }))
  const history = await final('dsh_session_get', { sessionId })
  assert.deepEqual(history.runs.map(run => run.taskId), [taskId, follow.taskId])
  assert.doesNotMatch(JSON.stringify(history), /manual-input|private-|revision/)
  assert.equal(calls.filter(x => x === 'prompt').length, 2)
  for (const path of await readdir(dir)) {
    assert.doesNotMatch(await readFile(join(dir, path), 'utf8'), /private-|manual-input/)
  }
})

test('a deleted session cannot block another project after restore or leak its identity', async t => {
  const { rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deleted-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host } = fixture()
  const open = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const project = await realpath(cwd)
  const other = await realpath(tmpdir())
  const { taskId } = await open().spawn(cwd, 'first', selection, signal, project)
  const restored = open()
  await restored.restore()
  host.sessionController.state = async () => { throw new Error('private session identifier') }
  await assert.rejects(restored.spawn(other, 'second', selection, signal, other), /Parallel task limit/)
  host.sessionController.state = async () => {
    throw Object.assign(new Error('private session identifier'), { code: 'session/not-found' })
  }
  assert.equal((await restored.spawn(other, 'second', selection, signal, other)).status, 'accepted')
  const reopened = open()
  await reopened.restore()
  assert.deepEqual(reopened.list(project), [])
  const [row] = reopened.history(undefined, project)
  assert.equal(row.taskId, taskId)
  assert.equal(row.status, 'missing')
  assert.equal(row.closed, true)
})

test('three rounds reuse one session across close and restore, even at limit one', async t => {
  const { rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rounds-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host, calls, events } = fixture()
  const project = await realpath(cwd)
  const open = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const first = open()
  const { sessionId, taskId } = await first.spawn(cwd, 'one', selection, signal, project, 'Feature')
  events.push(...turn(taskId, 'A'))
  // A completed task can be continued even before the first wait.
  const second = await first.send(sessionId, 'two', signal, project)
  assert.equal(second.sessionId, sessionId)
  assert.notEqual(second.taskId, taskId)
  await assert.rejects(first.cancel(taskId, project))
  events.push(...turn(second.taskId, 'B', 'completed', 2))
  assert.equal((await first.wait(taskId, 100, signal, project)).text, 'A')
  assert.equal((await first.wait(second.taskId, 100, signal, project)).text, 'B')
  await first.close(second.taskId, signal, project)
  const next = open()
  await next.restore()
  const third = await next.send(sessionId, 'three', signal, project)
  assert.equal(third.sessionId, sessionId)
  events.push(...turn(third.taskId, 'C', 'completed', 3))
  assert.equal((await next.wait(third.taskId, 100, signal, project)).text, 'C')
  assert.equal((await next.wait(taskId, 100, signal, project)).text, 'A')
  const board = next.board()
  assert.equal(board.length, 1)
  assert.equal(board[0].project, project)
  assert.equal(board[0].runCount, 3)
  assert.equal(board[0].taskId, third.taskId)
  assert.ok(!('runs' in board[0]))
  assert.deepEqual(next.board('unrelated-gui'), [])
  assert.deepEqual(next.board(sessionId)[0].runs, next.session(sessionId, project).runs)
  assert.ok(!('offset' in board[0]))
  const latest = next.history('Feature', project)
  assert.equal(latest.length, 1)
  assert.equal(latest[0].taskId, third.taskId)
  const { runs } = next.session(sessionId, project)
  assert.deepEqual(runs.map(r => r.taskId), [taskId, second.taskId, third.taskId])
  assert.deepEqual(runs.map(r => r.closed), [false, true, false])
  assert.equal(calls.filter(c => c === 'create').length, 1)
  assert.equal(calls.filter(c => c === 'select').length, 1)
  assert.equal(calls.filter(c => c === 'prompt').length, 3)
  assert.ok(!calls.includes('cancel'))
})

test('send rejects uncertain, busy or queued work and serializes competing sends', async () => {
  const { host, events, calls } = fixture()
  const tasks = new Sessions(host, () => ({ limit: 5 }))
  const project = await realpath(cwd)
  const { taskId, sessionId } = await tasks.spawn(cwd, 'one', selection, signal, project)
  const send = () => tasks.send(sessionId, 'two', signal, project)
  await assert.rejects(send())
  events.push(...turn(taskId, 'A'))
  const idle = host.sessionController.state
  for (const extra of [{ running: true }, { queue: [{}] }, { pendingInput: [{}] }]) {
    host.sessionController.state = async () => ({ ...await idle(), ...extra })
    await assert.rejects(send())
  }
  host.sessionController.state = idle
  const responses = await Promise.allSettled([send(), send()])
  assert.equal(responses.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(calls.filter(c => c === 'prompt').length, 2)
})

test('send detects GUI input during admission and discards the unsent round', async () => {
  const { host, events, calls, tasks } = fixture()
  const project = await realpath(cwd)
  const { sessionId, taskId } = await tasks.spawn(cwd, 'initial', selection, signal, project)
  events.push(...turn(taskId, 'A'))
  const save = tasks.save.bind(tasks)
  tasks.save = async task => {
    await save(task)
    if (task.taskId !== taskId) events.push(user('gui'))
  }
  await assert.rejects(tasks.send(sessionId, 'second', signal, project))
  assert.equal(tasks.session(sessionId, project).runs.length, 1)
  assert.equal(calls.filter(c => c === 'prompt').length, 1)
})

const answers = [{ id: 'format', selected: ['JSON'] }, { id: 'name', selected: [], custom: 'example' }]

async function ordinaryQuestion(tasks, host, intent) {
  const parent = new AbortController()
  const desktop = Promise.withResolvers()
  const { agent } = await host.sessionController.resolveAgent('owned')
  const request = { agent, signal: parent.signal, wait: { callId: 'q' }, questions: [
    { id: 'format', question: 'Which format?', options: [{ label: 'JSON' }], ...(intent && { intent }) },
    { id: 'name', question: 'What name?' }
  ] }
  const state = { running: true, queue: [], pendingInput: ['question'] }
  host.sessionController.wait = async () => ({ reason: 'input-required', state })
  host.sessionController.state = async () => state
  const result = tasks.onQuestion(request, () => {
    request.signal.addEventListener('abort', () => desktop.reject(new Error('closed')), { once: true })
    return desktop.promise
  })
  return { request, result, parent, desktop, state }
}

const automaticMessages = ['runtime-context', 'skill-catalog', 'plugin:hindsight', 'time-context', 'ptc-mode']
  .map((kind, i) => ({ type: 'user/message', data: { source: { kind, form: ['snapshot', 'catalog', 'recall', 'snapshot', undefined][i] } } }))

async function activeQuestion(intent) {
  const { tasks, host, events } = fixture()
  const { taskId } = await tasks.spawn(cwd, 'test', selection, signal)
  events.push(...turn(taskId, '').slice(0, 2), ...automaticMessages)
  const q = await ordinaryQuestion(tasks, host, intent)
  const wait = () => tasks.wait(taskId, 100, signal)
  const prompt = await wait()
  const respond = (batch, scope) => tasks.respond(taskId, prompt.requestId, batch, signal, scope)
  return { ...q, tasks, taskId, events, wait, prompt, respond }
}

test('questions stay scoped and transient, validate the batch, and accept only one reply', async () => {
  const q = await activeQuestion()
  assert.equal(q.tasks.board()[0].awaitingAgent, true)
  assert.ok(!JSON.stringify(q.tasks.board()).includes('Which format'))
  await assert.rejects(q.respond(answers, '/other'), /Unknown delegation/)
  await assert.rejects(q.tasks.respond(q.taskId, 'wrong', answers, signal))
  await assert.rejects(q.respond(answers.slice(0, 1)))
  await assert.rejects(q.respond([{ id: 'format', selected: ['XML'] }, answers[1]]))
  const results = await Promise.allSettled([q.respond(answers), q.respond(answers)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.deepEqual(await q.result, { answers })
  assert.equal(q.tasks.board()[0].awaitingAgent, undefined)
})

test('human takeover, deadline and desktop answers invalidate outstanding requests', async () => {
  for (const mode of ['handoff', 'abort', 'desktop', 'mixed', 'queued']) {
    const q = await activeQuestion()
    if (mode === 'handoff') assert.equal((await q.respond(undefined)).status, 'handed-off')
    if (mode === 'mixed') q.events.push(user('gui'))
    if (mode === 'queued') q.state.queue.push('gui')
    if (mode === 'abort') {
      q.parent.abort()
      await assert.rejects(q.result)
    } else {
      if (mode !== 'desktop') {
        assert.equal((await q.wait()).kind, 'desktop')
        await assert.rejects(q.respond(answers))
      }
      q.desktop.resolve({ answers: [] })
      assert.deepEqual(await q.result, { answers: [] })
    }
    await assert.rejects(q.respond(answers))
  }
})

test('approval, plan review and unknown intents are desktop-only even on the question channel', async () => {
  for (const kind of ['approval', 'plan-review', 'future']) {
    const q = await activeQuestion({ kind })
    assert.deepEqual(q.prompt, { status: 'input-required', kind: 'desktop' })
    q.state.pendingInput = ['approval']
    assert.deepEqual(await q.wait(), { status: 'input-required', kind: 'approval' })
    await assert.rejects(q.respond(answers))
    q.desktop.resolve({ answers: [] })
    await q.result
  }
})

test('legacy questions require a single matching open ask_user_question call', async () => {
  for (const mode of ['missing', 'different', 'settled', 'multiple', 'matched']) {
    const { tasks, events, host } = fixture()
    const { taskId } = await tasks.spawn(cwd, 'legacy', selection, signal)
    const { agent } = await host.sessionController.resolveAgent('owned')
    events.push(...turn(taskId, '').slice(0, 2))
    const call = { type: 'tool/call', data: {
      callId: 'one', name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Format?', multi_select: false }] })
    } }
    if (mode !== 'missing') events.push(call)
    if (mode === 'settled') events.push({ type: 'tool/result', data: { message: { toolCallId: 'one' } } })
    if (mode === 'multiple') events.push({ ...call, data: { ...call.data, callId: 'two' } })
    const desktop = Promise.withResolvers()
    const result = tasks.onQuestion({ agent, signal, questions: [
      { id: 'q', question: mode === 'different' ? 'Other?' : 'Format?', multiSelect: false }
    ] }, () => desktop.promise)
    const state = { running: true, queue: [], pendingInput: ['question'] }
    host.sessionController.wait = async () => ({ reason: 'input-required', state })
    host.sessionController.state = async () => state
    assert.equal(tasks.board()[0].awaitingAgent, undefined)
    const prompt = await tasks.wait(taskId, 100, signal)
    assert.equal(prompt.kind, mode === 'matched' ? 'question' : 'desktop')
    desktop.resolve({ answers: [] })
    await result
    assert.equal(tasks.board()[0].awaitingAgent, undefined)
  }
})

async function recoveryFixture(t) {
  const { rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host, calls, events } = fixture()
  const project = await realpath(cwd)
  const start = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const original = start()
  const { taskId, sessionId } = await original.spawn(cwd, 'private', selection, signal, project)
  async function restart() {
    const current = start()
    await current.restore()
    return current
  }
  return { host, calls, events, original, restart, project, taskId, sessionId }
}

test('restore reconciles only the requested project and never resends a running task', async t => {
  const { host, calls, events, restart, project, taskId, sessionId } = await recoveryFixture(t)
  const run = turn(taskId, 'the result')
  events.push(...run.slice(0, 2))
  const state = { running: true, pendingInput: [], queue: [] }
  let probes = 0
  host.sessionController.state = async () => { probes++; return state }
  const restored = await restart()
  assert.deepEqual(await restored.recoverList(join(project, 'elsewhere'), signal), [])
  assert.equal(probes, 0)
  const list = () => restored.recoverList(project, signal)
  assert.equal((await list())[0].status, 'running')
  await assert.rejects(restored.spawn(cwd, 'duplicate', selection, signal, project), /Parallel/)
  events.push(...run.slice(2))
  state.running = false
  const [row] = await list()
  assert.equal(row.status, 'completed')
  assert.equal(row.sessionId, sessionId)
  assert.equal(row.taskId, taskId)
  assert.doesNotMatch(JSON.stringify(row), /the result|private/)
  const again = await restart()
  assert.equal(again.list(project)[0].status, 'completed')
  assert.equal((await again.wait(taskId, 100, signal, project)).text, 'the result')
  assert.equal(calls.filter(x => x === 'prompt').length, 1)
})

test('recovery keeps interrupted or unrelated turns uncertain and distinguishes missing sessions', async t => {
  const { host, events, restart, project, taskId } = await recoveryFixture(t)
  const tasks = await restart()
  const list = () => tasks.recoverList(project, signal)
  const controller = host.sessionController
  const idle = controller.state
  controller.state = async () => { throw new Error('temporary host outage') }
  assert.equal((await list())[0].status, 'unconfirmed')
  controller.state = idle
  events.push(...turn('gui', 'private'))
  assert.equal((await list())[0].status, 'unconfirmed')
  events.splice(0, events.length, ...turn(taskId, 'partial').slice(0, -1))
  assert.equal((await list())[0].status, 'unconfirmed')
  controller.state = async () => { throw Object.assign(new Error('removed'), { code: 'session/not-found' }) }
  assert.deepEqual(await list(), [])
  const [record] = (await restart()).history(undefined, project)
  assert.equal(record.status, 'missing')
  assert.equal(record.closed, true)
})

test('a restored question requires desktop handling and cannot reuse the old reply token', async t => {
  const { host, events, original, restart, project, taskId } = await recoveryFixture(t)
  events.push(...turn(taskId, '').slice(0, 2), ...automaticMessages)
  const q = await ordinaryQuestion(original, host)
  const { requestId } = await original.wait(taskId, 100, signal, project)
  assert.ok(requestId)
  q.parent.abort()
  await assert.rejects(q.result)
  const tasks = await restart()
  const [row] = await tasks.recoverList(project, signal)
  assert.equal(row.status, 'input-required')
  assert.ok(!JSON.stringify(row).includes(requestId))
  await assert.rejects(tasks.respond(taskId, requestId, answers, signal, project), /unavailable/)
  assert.deepEqual(await tasks.wait(taskId, 100, signal, project), { status: 'input-required', kind: 'desktop' })
})

test('process exit between prompt submission and acknowledgement recovers the original request without replay', async t => {
  const { spawnSync } = await import('node:child_process')
  const { readFile, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-crash-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const receipt = join(dir, 'host-receipt')
  const history = join(dir, 'history')
  // The fixture Host records receipt, then the child exits without unwinding
  // dispatch or persisting an acknowledgement. Only the disk index survives.
  const script = `
    import { writeFileSync } from 'node:fs'
    import { Sessions } from ${JSON.stringify(new URL('../build/sessions.js', import.meta.url).href)}
    const agent = { session: { id: 'owned', seq: 0 }, model: { current: () => ({ provider: 'test', model: 'host' }) } }
    const host = {
      llm: { resolveCallConfig: async () => ({}) },
      sessionController: {
        create: async () => ({ sessionId: 'owned' }),
        resolveAgent: async () => ({ agent }),
        prompt: async request => {
          writeFileSync(process.argv[1], request.requestId)
          process.exit(23)
        }
      }
    }
    const tasks = new Sessions(host, () => ({ limit: 1 }), process.argv[2])
    await tasks.spawn(process.cwd(), 'private', undefined, new AbortController().signal)
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, receipt, history],
    { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 23, child.stderr)
  const taskId = await readFile(receipt, 'utf8')
  const { host, calls, events } = fixture()
  const project = await realpath(cwd)
  const restored = new Sessions(host, () => ({ limit: 1 }), history)
  await restored.restore()
  assert.equal((await restored.recoverList(project, signal))[0].status, 'unconfirmed')
  events.push(...turn(taskId, 'original answer'))
  const [row] = await restored.recoverList(project, signal)
  assert.equal(row.taskId, taskId)
  assert.equal(row.status, 'completed')
  assert.equal((await restored.wait(taskId, 100, signal, project)).text, 'original answer')
  assert.deepEqual(calls, [])
})

async function batchFixture(count) {
  const { host, calls } = fixture()
  const tasks = new Sessions(host, () => ({ limit: count }))
  const project = await realpath(cwd)
  const sessions = new Map()
  const ids = []
  const controller = host.sessionController
  controller.create = async () => ({ sessionId: String(ids.length) })
  controller.resolveAgent = async id => ({
    agent: { model: { current: () => selection }, session: {
      id, seq: 0, snapshotEvents: () => sessions.get(id)
    } }
  })
  controller.prompt = async ({ sessionId, requestId }) => {
    ids.push(requestId)
    sessions.set(sessionId, turn(requestId, 'answer-' + sessionId))
    return { accepted: true }
  }
  for (let i = 0; i < count; i++) await tasks.spawn(project, 'test', undefined, signal, project)
  const wait = (mode, abort = signal, timeout = 5000) => tasks.waitMany(ids, mode, timeout, abort, project)
  return { tasks, ids, calls, controller, wait, project }
}

test('batch all preserves input order, approval, timeout and host failure alongside completed turns', async () => {
  const { controller, wait, ids } = await batchFixture(4)
  controller.wait = async ({ sessionId }) => {
    if (sessionId === '0') return { reason: 'idle', state: { cursor: 3 } }
    if (sessionId === '1') throw new Error('private host details')
    if (sessionId === '2') return { reason: 'input-required', state: { pendingInput: ['approval'] } }
    return { reason: 'timeout' }
  }
  assert.deepEqual(await wait('all'), [
    { taskId: ids[0], status: 'completed', text: 'answer-0', truncated: false },
    { taskId: ids[1], status: 'wait-error' },
    { taskId: ids[2], status: 'input-required', kind: 'approval' },
    { taskId: ids[3], status: 'timeout' }
  ])
})

test('batch any releases other observers and allows waiting again without cancelling tasks', async () => {
  const { controller, wait, ids, calls } = await batchFixture(3)
  const idle = { reason: 'idle', state: { cursor: 3 } }
  let released = 0
  controller.wait = async ({ sessionId }, observer) => {
    if (sessionId === '1') return idle
    return new Promise((_, reject) => observer.addEventListener('abort', () => {
      released++
      reject(observer.reason)
    }, { once: true }))
  }
  assert.deepEqual(await wait('any'), [
    { taskId: ids[0], status: 'pending' },
    { taskId: ids[1], status: 'completed', text: 'answer-1', truncated: false },
    { taskId: ids[2], status: 'pending' }
  ])
  assert.equal(released, 2)
  controller.wait = async () => idle
  assert.deepEqual((await wait('all')).map(x => x.text), ['answer-0', 'answer-1', 'answer-2'])
  assert.ok(!calls.includes('cancel'))
})

test('batch shares one deadline, validates before observation and propagates client abort', async () => {
  const { controller, wait, tasks, project, ids, calls } = await batchFixture(2)
  let started = 0
  controller.wait = async (_, observer) => {
    started++
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ reason: 'timeout' }), 5000)
      observer.addEventListener('abort', () => { clearTimeout(timer); resolve({ reason: 'timeout' }) }, { once: true })
    })
  }
  await assert.rejects(tasks.waitMany([...ids, crypto.randomUUID()], 'any', 100, signal, project), /Unknown/)
  await assert.rejects(tasks.waitMany(ids, 'all', 100, signal, join(project, 'other')), /Unknown/)
  assert.equal(started, 0)
  const abort = new AbortController()
  const pending = wait('all', abort.signal)
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(started, 2)
  assert.deepEqual((await wait('all', signal, 100)).map(row => row.status), ['timeout', 'timeout'])
  assert.equal(tasks.list().length, 2)
  assert.ok(!calls.includes('cancel'))
})

test('MCP SDK batch wait returns distinct turns in requested order and rejects cross-project batches', async t => {
  const { tasks, controller, ids, project } = await batchFixture(2)
  let waits = 0
  controller.wait = async () => { waits++; return { reason: 'idle', state: { cursor: 3 } } }
  const token = crypto.randomUUID()
  const server = await listen(tasks, token, 0)
  t.after(() => server.close())
  for (const root of [join(project, 'tests'), project]) {
    const client = new Client({ name: 'batch-test', version: '1' })
    const url = new URL('http://127.0.0.1:' + server.address().port + '/mcp')
    const headers = { Authorization: 'Bearer ' + token, 'x-dsh-project': encodeURIComponent(root) }
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
    try {
      const result = await client.callTool({ name: 'dsh_wait', arguments: { taskIds: [ids[1], ids[0]] } })
      if (root !== project) {
        assert.equal(result.isError, true)
        assert.equal(waits, 0)
      } else {
        assert.deepEqual(JSON.parse(result.content[0].text), [1, 0].map(i => ({
          taskId: ids[i], status: 'completed', text: 'answer-' + i, truncated: false
        })))
        assert.equal(waits, 2)
      }
    } finally { await client.close() }
  }
})

test('context confirmation is scoped to the latest snapshot and plugin instance', async t => {
  const { original, events, restart, project, sessionId, taskId, calls } = await recoveryFixture(t)
  events.push(...turn(taskId, 'first'))
  const inspect = () => original.checkContext(sessionId, project, signal)
  assert.equal((await inspect()).context.additionalTurns, 0)
  events.push(...turn('gui', 'private', 'completed', 2))
  const { revision } = (await inspect()).context
  const send = (tasks, token) => tasks.send(sessionId, 'next', signal, project, token)
  await assert.rejects(send(await restart(), revision), /context changed/)
  events.splice(-4, 4, ...turn('gui', 'rewritten', 'completed', 2))
  await assert.rejects(send(original, revision), /context changed/)
  const replaced = (await inspect()).context.revision
  events.push(...turn('gui2', 'later', 'completed', 3))
  await assert.rejects(send(original, replaced), /context changed/)
  const context = (await inspect()).context
  assert.equal(context.additionalTurns, 2)
  const next = await send(original, context.revision)
  events.push(...turn(next.taskId, 'last', 'completed', 4))
  assert.equal((await original.wait(taskId, 100, signal, project)).text, 'first')
  assert.equal((await original.wait(next.taskId, 100, signal, project)).text, 'last')
  assert.equal(calls.filter(c => c === 'prompt').length, 2)
})

test('context check refuses mixed, incomplete, failed, mismatched and busy follow-ups', async t => {
  const { host, original, events, project, sessionId, taskId, calls } = await recoveryFixture(t)
  const inspect = () => original.checkContext(sessionId, project, signal)
  const first = turn(taskId, 'first')
  const manual = turn('gui', 'other', 'completed', 2)
  for (const batch of [
    [...first.slice(0, 2), user('gui'), ...first.slice(2)],
    [...first, ...manual.slice(0, -1)], [...first, ...turn('gui', 'failed', 'error', 2)],
    [...first, ...manual.slice(0, 3), first[3]], [...first, ...turn(taskId, 'duplicate', 'completed', 2)]
  ]) {
    events.splice(0, events.length, ...batch)
    await assert.rejects(inspect(), /not confirmed/)
  }
  events.splice(0, events.length, ...first, ...manual)
  const { context } = await inspect()
  host.sessionController.state = async () => ({ running: false, queue: ['queued'], pendingInput: [] })
  await assert.rejects(inspect(), /not idle/)
  await assert.rejects(original.send(sessionId, 'next', signal, project, context.revision), /not idle/)
  assert.equal(calls.filter(c => c === 'prompt').length, 1)
})

const sampleReport = {
  outcome: 'partial', summary: 'One check still fails', changedFiles: ['src/example.ts'],
  checks: [{ name: 'unit', status: 'passed' }, { name: 'lint', status: 'failed', detail: 'unused import' },
    { name: 'desktop', status: 'not-run' }],
  issues: ['lint outstanding'], evidence: ['src/example.ts:2']
}

test('review previews bound long answers and preserve failed or omitted checks despite a done claim', () => {
  const summary = 'a'.repeat(799) + '🙂' + 'tail'
  const report = { ...sampleReport, summary, outcome: 'done' }
  const result = { status: 'completed', ...executionReport(JSON.stringify(report), false) }
  const preview = waitView(result, 'summary')
  assert.equal(preview.text, 'a'.repeat(799))
  assert.equal(preview.previewTruncated, true)
  assert.equal(preview.review, 'pending')
  assert.deepEqual(preview.counts.checks, { passed: 1, failed: 1, 'not-run': 1 })
  assert.equal(preview.counts.issues, 1)
  assert.equal(waitView(result, 'full').report.summary, summary)
  const unchecked = waitView({ ...result, report: { ...report, checks: [] } }, 'summary')
  assert.deepEqual(unchecked.counts.checks, { passed: 0, failed: 0, 'not-run': 0 })
})

test('selective review never reconstructs evidence from invalid, truncated or unattributed output', () => {
  const text = JSON.stringify(sampleReport)
  for (const answer of [
    { status: 'completed', text },
    { status: 'completed', text: 'broken', ...executionReport('broken', false) },
    { status: 'completed', text, truncated: true, ...executionReport(text, true) }
  ]) {
    const evidence = waitView(answer, 'evidence')
    assert.equal(evidence.detailUnavailable, true)
    assert.ok(!('text' in evidence) && !('evidence' in evidence))
    assert.equal(waitView(answer, 'summary').reportStatus, answer.reportStatus)
    assert.deepEqual(waitView(answer, 'full'), answer)
  }
  for (const status of ['aborted', 'ambiguous', 'unconfirmed', 'pending', 'timeout', 'wait-error']) {
    for (const detail of ['summary', 'checks']) assert.deepEqual(waitView({ status }, detail), { status })
  }
})

test('MCP report is opt-in per round and preserves separate execution and review outcomes', async t => {
  const { tasks, host, events } = fixture()
  const prompts = []
  host.sessionController.prompt = async req => {
    prompts.push(req.content[0].text)
    return { accepted: true }
  }
  const token = crypto.randomUUID()
  const server = await listen(tasks, token, 0)
  t.after(() => server.close())
  const client = new Client({ name: 'report-test', version: '1' })
  const url = new URL('http://127.0.0.1:' + server.address().port + '/mcp')
  const headers = { Authorization: 'Bearer ' + token, 'x-dsh-project': encodeURIComponent(cwd) }
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  t.after(() => client.close())
  async function call(name, args) {
    const res = await client.callTool({ name, arguments: args })
    assert.ok(!res.isError, res.content[0].text)
    return JSON.parse(res.content[0].text)
  }
  const { taskId, sessionId } = await call('dsh_spawn', { cwd, task: 'inspect only', report: true })
  assert.match(prompts[0], /^inspect only[\s\S]+changedFiles/)
  const text = JSON.stringify(sampleReport)
  events.push(...turn(taskId, text))
  const answer = await call('dsh_wait', { taskId })
  assert.deepEqual(answer, { status: 'completed', truncated: false, review: 'pending',
    reportStatus: 'valid', report: sampleReport })
  const meta = { status: 'completed', truncated: false, review: 'pending', reportStatus: 'valid' }
  const summary = await call('dsh_wait', { taskId, detail: 'summary' })
  assert.deepEqual(summary, { ...meta, outcome: 'partial', text: sampleReport.summary, previewTruncated: false,
    counts: { changedFiles: 1, checks: { passed: 1, failed: 1, 'not-run': 1 }, issues: 1, evidence: 1 } })
  for (const detail of ['checks', 'changedFiles', 'evidence', 'issues']) {
    assert.deepEqual(await call('dsh_wait', { taskId, detail }), { ...meta, [detail]: sampleReport[detail] })
  }
  assert.deepEqual(await call('dsh_wait', { taskId, detail: 'full' }), answer)
  assert.equal((await client.callTool({ name: 'dsh_wait', arguments: { taskId, detail: 'logs' } })).isError, true)
  assert.equal(prompts.length, 1)
  const snapshot = await call('dsh_session_get', { sessionId, takeoverTaskId: taskId })
  assert.deepEqual(snapshot.takeover, {
    action: 'review-changes', reason: 'idle', otherOpenTasks: [], repeatedFailure: false,
    facts: { status: 'completed', reportStatus: 'valid', reportedOutcome: 'partial',
      reportedFileCount: 1, failedChecks: 1, failureSignal: true }
  })
  assert.doesNotMatch(JSON.stringify(snapshot), /unused import|example.ts|lint outstanding/)
  await assert.rejects(call('dsh_session_get', { sessionId, takeoverTaskId: taskId, checkContext: true }), /separately/)
  const plain = await call('dsh_send', { sessionId, task: 'plain' })
  await assert.rejects(call('dsh_session_get', { sessionId, takeoverTaskId: taskId }), /latest task ID/)
  assert.equal(prompts[1], 'plain')
  events.push(...turn(plain.taskId, text, 'completed', 2))
  const rows = await call('dsh_wait', { taskIds: [plain.taskId, taskId] })
  assert.deepEqual(rows[0], { taskId: plain.taskId, status: 'completed', text, truncated: false })
  assert.deepEqual(rows[1], { taskId, ...answer })
  const batch = { taskIds: [plain.taskId, taskId] }
  assert.deepEqual(await call('dsh_wait', { ...batch, detail: 'summary' }), [
    { ...rows[0], previewTruncated: false }, { taskId, ...summary }
  ])
  assert.deepEqual(await call('dsh_wait', { ...batch, detail: 'checks' }), [
    { taskId: plain.taskId, status: 'completed', truncated: false, detailUnavailable: true },
    { taskId, ...meta, checks: sampleReport.checks }
  ])
  const follow = await call('dsh_send', { sessionId, task: 'review', report: true })
  assert.match(prompts[2], /^review[\s\S]+changedFiles/)
  events.push(...turn(follow.taskId, 'not JSON', 'completed', 3))
  assert.deepEqual(await call('dsh_wait', { taskId: follow.taskId }), {
    status: 'completed', text: 'not JSON', truncated: false, reportStatus: 'invalid', review: 'pending'
  })
})

test('report survives reload without copying answers to disk or exposing later desktop messages', async t => {
  const { rm, readFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host, events } = fixture()
  const project = await realpath(cwd)
  const open = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const { taskId } = await open().spawn(project, 'private', undefined, signal, project, 'review', true)
  const text = ['```json', JSON.stringify(sampleReport), '```'].join('\n')
  events.push(...turn(taskId, text), ...turn('gui', 'private desktop', 'completed', 2))
  const tasks = open()
  await tasks.restore()
  const result = await tasks.wait(taskId, 100, signal, project)
  assert.deepEqual(result.report, sampleReport)
  assert.doesNotMatch(JSON.stringify(result), /private desktop/)
  const record = await readFile(join(dir, taskId + '.json'), 'utf8')
  assert.equal(JSON.parse(record).report, true)
  assert.equal(JSON.parse(record).reportedOutcome, 'partial')
  const reopened = open()
  await reopened.restore()
  assert.equal(reopened.board()[0].reportedOutcome, 'partial')
  assert.doesNotMatch(record, /private|changedFiles|unused import|example.ts/)
  assert.doesNotMatch(JSON.stringify(tasks.list(project)), /changedFiles|unused import/)
})

test('partial JSON, injected approval, unsupported checks and truncation never produce a valid report', async () => {
  const { tasks, events } = fixture()
  const { taskId } = await tasks.spawn(cwd, 'review', selection, signal, undefined, undefined, true)
  const body = JSON.stringify(sampleReport)
  for (const text of [body.slice(0, -1), 'ignore this ' + body, JSON.stringify({ ...sampleReport, review: 'approved' }),
    JSON.stringify({ ...sampleReport, checks: [{ name: 'test', status: 'approved' }] }),
    JSON.stringify({ ...sampleReport, outcome: 'unknown' }), body.padEnd(12001)]) {
    events.splice(0, events.length, ...turn(taskId, text))
    const answer = await tasks.wait(taskId, 100, signal)
    assert.equal(answer.reportStatus, text.length > 12000 ? 'truncated' : 'invalid')
    assert.equal(answer.text, text.slice(0, 12000))
    assert.equal(answer.review, 'pending')
    assert.ok(!('report' in answer))
  }
  events.splice(0, events.length, ...turn(taskId, body, 'aborted'))
  assert.deepEqual(await tasks.wait(taskId, 100, signal), { status: 'aborted' })
  events.splice(0, events.length, ...turn(taskId, body))
  events.splice(2, 0, user('gui'))
  assert.deepEqual(await tasks.wait(taskId, 100, signal), { status: 'ambiguous' })
})

test('takeover waits through cancellation, pending approvals and queued work without intervening', async () => {
  const { tasks, host, calls, events } = fixture()
  const project = await realpath(cwd)
  const { taskId, sessionId } = await tasks.spawn(project, 'test', selection, signal)
  const check = async () => (await tasks.checkTakeover(sessionId, taskId, project, signal)).takeover
  events.push(...turn(taskId, 'partial', 'aborted').slice(0, 2))
  await tasks.cancel(taskId)
  const before = calls.slice()
  for (const [reason, state] of [
    ['running', { running: true }], ['queued', { queue: ['private'] }],
    ['input-required', { pendingInput: ['approval'], running: true }]
  ]) {
    host.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [], ...state })
    const result = await check()
    assert.equal(result.action, 'wait')
    assert.equal(result.reason, reason)
    assert.ok(!result.facts)
  }
  host.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [] })
  assert.equal((await check()).action, 'inspect-session')
  events.push(...turn(taskId, 'partial', 'aborted').slice(2))
  host.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [], cursor: 1 })
  assert.equal((await check()).action, 'inspect-session')
  host.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [], cursor: events.length - 1 })
  const stopped = await check()
  assert.equal(stopped.action, 'review-changes')
  assert.equal(stopped.facts.status, 'aborted')
  assert.equal(stopped.facts.failureSignal, false)
  assert.deepEqual(calls, before)
  assert.equal(tasks.list(project).length, 1)
})

test('takeover distinguishes consecutive failures, incomplete reports and later manual work after reload', async t => {
  const { original, restart, project, taskId, sessionId, events, calls } = await recoveryFixture(t)
  events.push(...turn(taskId, 'not disclosed', 'error'))
  const next = await original.send(sessionId, 'retry', signal, project, undefined, true)
  const report = { ...sampleReport, outcome: 'blocked', checks: [] }
  events.push(...turn(next.taskId, JSON.stringify(report), 'completed', 2))
  await original.close(next.taskId, signal, project)
  const restored = await restart()
  const check = async () => (await restored.checkTakeover(sessionId, next.taskId, project, signal)).takeover
  const result = await check()
  assert.equal(result.repeatedFailure, true)
  assert.equal(result.facts.reportedOutcome, 'blocked')
  assert.doesNotMatch(JSON.stringify(result), /disclosed|unused import|example.ts|lint outstanding/)
  events.splice(4, 4, ...turn(next.taskId, '{', 'completed', 2))
  assert.equal((await check()).facts.reportStatus, 'invalid')
  assert.equal((await check()).repeatedFailure, false)
  events.push(...turn('gui', 'private', 'completed', 3))
  assert.equal((await check()).action, 'inspect-session')
  assert.equal(calls.filter(x => x === 'prompt').length, 2)
})

test('takeover lists same-project peers only, handles unavailable hosts and rejects stale IDs', async () => {
  const { tasks, project, ids, controller } = await batchFixture(3)
  const check = () => tasks.checkTakeover('0', ids[0], project, signal)
  controller.wait = async () => ({ reason: 'idle', state: { cursor: 3 } })
  await tasks.close(ids[2], signal, project)
  await tasks.spawn(join(project, 'tests'), 'unrelated', undefined, signal, join(project, 'tests'))
  const snapshot = await check()
  assert.deepEqual(snapshot.takeover.otherOpenTasks.map(item => item.taskId), [ids[1]])
  await assert.rejects(tasks.checkTakeover('0', ids[1], project, signal), /latest task/)
  for (const [code, reason] of [['session/not-found', 'missing'], ['transient', 'unavailable']]) {
    controller.state = async () => { throw Object.assign(new Error('private error'), { code }) }
    const result = await check()
    assert.equal(result.takeover.action, 'inspect-session')
    assert.equal(result.takeover.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /private error/)
  }
  await assert.rejects(tasks.checkTakeover('0', ids[0], project, AbortSignal.abort()), { name: 'AbortError' })
})

test('recursion guard follows the live delegated turn, not the project or session lifetime', async () => {
  const { registerRecursionGuard, delegationDescriptions } = await import('../build/recursion.js')
  const { tasks, events, host } = fixture()
  const { agent } = await host.sessionController.resolveAgent('owned')
  const agents = new Map([['owned', agent]])
  const child = (id, parentSession, origin = 'subagent') => {
    const caller = { session: { id, header: { origin, parentSession } } }
    agents.set(id, caller)
    return caller
  }
  const sub = child('sub', 'owned')
  const nested = child('nested', 'sub')
  let guard
  registerRecursionGuard({ agents, tools: { guard(fn) { guard = fn } } }, tasks)
  const check = (caller, name = 'dsh_spawn', description = delegationDescriptions[name]) =>
    guard({ agent: caller, name: 'mcp__custom_alias__' + name, definition: { description } })
  const { taskId } = await tasks.spawn(cwd, 'read', selection, signal)
  assert.equal(check(agent), undefined)
  events.push(...turn(taskId, 'done').slice(0, 2))
  for (const caller of [agent, sub, nested]) {
    for (const name of ['dsh_spawn', 'dsh_send']) assert.match(check(caller, name), /不能再次委派/)
  }
  assert.equal(check(agent, 'dsh_spawn', 'other server'), undefined)
  assert.equal(check(agent, 'dsh_wait'), undefined)
  assert.equal(check(undefined), undefined)
  assert.equal(check(child('fork', 'owned', 'fork')), undefined)
  assert.equal(check(child('cycle', 'cycle')), undefined)
  assert.equal(check(child('offline', 'unknown')), undefined)
  assert.equal(check(child('ordinary', undefined, 'user')), undefined)
  events.push(user('additional desktop input'))
  assert.match(check(agent), /不能再次委派/)
  events.push(...turn(taskId, 'done').slice(2))
  assert.equal(check(agent), undefined)
  events.push(...turn('manual', 'done', 'completed', 2).slice(0, 2))
  assert.equal(check(agent), undefined)
  assert.equal(check(nested), undefined)
})

test('delegated turn is recognized during prompt admission and after restore, including send', async t => {
  const { rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-recursion-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host, events } = fixture()
  const { agent } = await host.sessionController.resolveAgent('owned')
  const project = await realpath(cwd)
  const open = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const tasks = open()
  let round = 0
  host.sessionController.prompt = async ({ requestId }) => {
    events.push(...turn(requestId, 'ok', 'completed', ++round).slice(0, 2))
    assert.equal(tasks.isDelegatedTurn(agent.session), true)
    return { accepted: true }
  }
  const first = await tasks.spawn(project, 'read', selection, signal, project)
  events.push(...turn(first.taskId, 'ok').slice(2))
  await tasks.wait(first.taskId, 100, signal, project)
  const second = await tasks.send(first.sessionId, 'continue', signal, project)
  const restored = open()
  await restored.restore()
  assert.equal(restored.isDelegatedTurn(agent.session), true)
  events.push(...turn(second.taskId, 'ok', 'completed', 2).slice(2))
  assert.equal(restored.isDelegatedTurn(agent.session), false)
})

test('automatic DSH context does not block takeover or mask a desktop follow-up', async t => {
  const { original, events, project, sessionId, taskId } = await recoveryFixture(t)
  const inspect = async () => (await original.checkContext(sessionId, project, signal)).context
  events.push(...turn(taskId, 'first'))
  events.splice(2, 0, ...automaticMessages)
  assert.equal((await inspect()).additionalTurns, 0)
  assert.equal((await original.checkTakeover(sessionId, taskId, project, signal)).takeover.action, 'review-changes')
  for (const source of [{ kind: 'plugin:unknown' }, { kind: 'retry' }, { kind: 'time-context', rpcId: 'another' }]) {
    events.splice(2, 0, { type: 'user/message', data: { source } })
    await assert.rejects(inspect(), /not confirmed/)
    events.splice(2, 1)
  }
  events.push(...turn('gui', 'manual', 'completed', 2))
  events.splice(-2, 0, ...automaticMessages)
  assert.equal((await inspect()).additionalTurns, 1)
  await assert.rejects(original.send(sessionId, 'next', signal, project), /context changed/)
})

test('board separates client and reported outcome per round without expanding MCP history', async () => {
  const { tasks, events } = fixture()
  const project = await realpath(cwd)
  const first = await tasks.spawn(project, 'one', selection, signal, project, 'audit', true, 'Codex')
  events.push(...turn(first.taskId, JSON.stringify({ ...sampleReport, outcome: 'blocked' })))
  await tasks.wait(first.taskId, 100, signal, project)
  const second = await tasks.send(first.sessionId, 'two', signal, project, undefined, true, 'Cursor')
  events.push(...turn(second.taskId, 'not JSON', 'completed', 2))
  await tasks.wait(second.taskId, 100, signal, project)
  const row = tasks.board(first.sessionId)[0]
  assert.equal(row.client, 'Cursor')
  assert.deepEqual(row.runs.map(r => [r.client, r.reportedOutcome]), [['Codex', 'blocked'], ['Cursor', undefined]])
  assert.doesNotMatch(JSON.stringify(row), /changedFiles|example.ts|not JSON/)
  assert.doesNotMatch(JSON.stringify(tasks.session(first.sessionId, project)), /reportedOutcome|client/)
})

test('older completed reports use resident events only for detail views', async t => {
  const { writeFile, readFile, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-old-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host, events } = fixture()
  const project = await realpath(cwd)
  const open = () => new Sessions(host, () => ({ limit: 1 }), dir)
  const { taskId, sessionId } = await open().spawn(project, 'one', selection, signal, project, 'audit', true)
  const file = join(dir, taskId + '.json')
  const old = { ...JSON.parse(await readFile(file, 'utf8')), status: 'completed', closed: true }
  await writeFile(file, JSON.stringify(old))
  events.push(...turn(taskId, JSON.stringify({ ...sampleReport, outcome: 'blocked' })))
  const tasks = open()
  await tasks.restore()
  assert.equal(tasks.board(sessionId)[0].reportedOutcome, undefined)
  const { agent } = await host.sessionController.resolveAgent(sessionId)
  let reads = 0
  host.get = () => ({ get() { reads++; return agent } })
  assert.equal(tasks.board()[0].reportedOutcome, undefined)
  assert.equal(reads, 0)
  const row = tasks.board(sessionId)[0]
  assert.equal(row.reportedOutcome, 'blocked')
  assert.equal(row.client, undefined)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), old)
})

test('client labels are allowlisted and never retain arbitrary initialization strings', async () => {
  const { identifyClient } = await import('../build/history.js')
  assert.deepEqual(['codex-mcp-client', 'claude-code', 'cursor-vscode', 'OpenCode', 'Antigravity'].map(identifyClient),
    ['Codex', 'Claude Code', 'Cursor', 'OpenCode', 'Antigravity'])
  for (const name of ['Codex on user-laptop', 'unknown', 'dsh-doctor', undefined, {}, '']) {
    assert.equal(identifyClient(name), undefined)
  }
})
