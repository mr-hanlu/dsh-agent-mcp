import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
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

function fixture() {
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
  return { tasks: new Sessions(host, () => ({ limit: 1 })), calls, events, host }
}

test('MCP SDK client can disconnect and recover an isolated turn', async t => {
  const { tasks, calls, events, host } = fixture()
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
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    assert.ok(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
    ['dsh_cancel', 'dsh_close', 'dsh_list', 'dsh_models', 'dsh_respond', 'dsh_send', 'dsh_session_get', 'dsh_sessions', 'dsh_spawn', 'dsh_wait'])
  assert.deepEqual(await call('dsh_models'), [{ provider: 'test', models: [{ model: 'flash', name: 'Flash' }] }])
  const { taskId } = await call('dsh_spawn', { cwd, task: 'test', selection })
  assert.deepEqual(calls, ['validate', 'create', 'select', 'prompt'])
  await client.close()
  client = await connect()
  t.after(() => client.close())
  assert.deepEqual(await call('dsh_list'), [{ taskId, model: selection }])
  events.push(...turn(taskId, 'ok').slice(0, 2))
  const wait = host.sessionController.wait
  const q = await ordinaryQuestion(tasks, host)
  const prompt = await call('dsh_wait', { taskId })
  assert.equal(prompt.kind, 'question')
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
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['build/cli.js', 'connect'], env }))
    t.after(() => client.close())
    return client
  }
  let client = await connect()
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
    ['dsh_cancel', 'dsh_close', 'dsh_list', 'dsh_models', 'dsh_respond', 'dsh_send', 'dsh_session_get', 'dsh_sessions', 'dsh_spawn', 'dsh_wait'])
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
  const { taskId } = await call('dsh_spawn', { cwd, task: 'test', selection })
  await client.close()
  client = await connect()
  assert.deepEqual(await call('dsh_list', {}), [{ taskId, model: selection }])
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
  assert.equal((await call('dsh_list', {})).length, 2)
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
  assert.deepEqual(await call('dsh_list', {}), [{ taskId: fresh.taskId, model: selection }])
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
  assert.equal((await resumed('dsh_list'))[0].taskId, taskId)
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
  await assert.rejects(final('dsh_send', { sessionId, task: 'after GUI' }))
  for (const path of await readdir(dir)) {
    assert.doesNotMatch(await readFile(join(dir, path), 'utf8'), /private-|manual-input/)
  }
  assert.equal(calls.filter(x => x === 'prompt').length, 1)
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

async function activeQuestion(intent) {
  const { tasks, host, events } = fixture()
  const { taskId } = await tasks.spawn(cwd, 'test', selection, signal)
  events.push(...turn(taskId, '').slice(0, 2))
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
