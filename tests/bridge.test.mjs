import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, stat } from 'node:fs/promises'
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
    session: { seq: 0, snapshotEvents: offset => events.slice(offset) }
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
      cancel: async () => calls.push('cancel')
    }
  }
  return { tasks: new Sessions(host, () => ({ roots: [cwd], limit: 1 })), calls, events, host }
}

test('MCP SDK client can disconnect and recover an isolated turn', async t => {
  const { tasks, calls, events } = fixture()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-test-'))
  const token = await loadToken(dir)
  assert.equal(await loadToken(dir), token)
  assert.equal((await stat(join(dir, 'token'))).mode & 0o777, 0o600)
  const http = await listen(tasks, token, 0)
  t.after(() => http.close())
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp')
  const headers = { Authorization: 'Bearer ' + token }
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
  assert.equal((await client.listTools()).tools.length, 6)
  assert.deepEqual(await call('dsh_models'), [{ provider: 'test', models: [{ model: 'flash', name: 'Flash' }] }])
  const { taskId } = await call('dsh_spawn', { cwd, task: 'test', selection })
  assert.deepEqual(calls, ['validate', 'create', 'select', 'prompt'])
  await client.close()
  client = await connect()
  t.after(() => client.close())
  assert.deepEqual(await call('dsh_list'), [{ taskId, model: selection }])
  events.push(...turn(taskId, 'ok'), ...turn('gui', 'private', 'completed', 2))
  assert.deepEqual(await call('dsh_wait', { taskId }), { status: 'completed', text: 'ok', truncated: false })
  await call('dsh_close', { taskId })
  assert.deepEqual(await call('dsh_list'), [])
})

test('deny unknown handles, roots and models before creation, reserve capacity atomically', async () => {
  const { tasks, calls } = fixture()
  await assert.rejects(tasks.cancel('personal'))
  await assert.rejects(tasks.spawn('/', 'x', selection, signal))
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
    assert.deepEqual(await tasks.wait(taskId, 100, signal), { status: reason })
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

test('per-task cwd and model preference, override policy and DSH fallback', async () => {
  const { host } = fixture()
  const settings = { roots: [], limit: 4, defaultProvider: 'test', defaultModel: 'flash' }
  const tasks = new Sessions(host, () => settings)
  await assert.rejects(tasks.spawn('.', 'x', undefined, signal), /Absolute/)
  await assert.rejects(tasks.spawn(join(cwd, 'package.json'), 'x', undefined, signal), /directory/)
  assert.equal((await tasks.spawn(cwd, 'x', undefined, signal)).model.model, 'flash')
  settings.defaultModel = 'unavailable'
  await assert.rejects(tasks.spawn(cwd, 'x', undefined, signal), /Unknown model/)
  assert.equal((await tasks.spawn(tmpdir(), 'x', selection, signal)).model.model, 'flash')
  settings.allowOverride = false
  await assert.rejects(tasks.spawn(cwd, 'x', selection, signal), /override disabled/)
  const fallback = new Sessions(fixture().host, () => ({ roots: [], limit: 1 }))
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
