import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { apply, Config } from '../build/index.js'
import { directory, discover, loadToken } from '../build/connection.js'

test('strategy config defaults older installations to balanced and rejects unsupported values', () => {
  assert.equal(Config({}).delegationStrategy.get(), 'balanced')
  for (const delegationStrategy of ['proactive', 'balanced', 'manual']) {
    assert.equal(Config({ delegationStrategy }).delegationStrategy.get(), delegationStrategy)
  }
  assert.throws(() => Config({ delegationStrategy: 'custom' }))
})

async function bind(port = 0, handler) {
  const server = createServer(handler)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server
}
async function freePort() {
  const server = await bind()
  const port = server.address().port
  server.close()
  return port
}

async function start(port) {
  const errors = []
  let update, dispose
  const config = { port, limit: 4, delegationStrategy: 'balanced' }
  await apply({
    logger: { error: error => errors.push(error) },
    on: (_, fn) => { update = fn },
    effect: fn => { dispose = fn() }
  }, Object.fromEntries(['port','limit','defaultProvider','defaultModel','defaultReasoningEffort','allowOverride','delegationStrategy']
    .map(key => [key, { get: () => config[key] }])))
  return { errors, dispose, change(value) { config.port = value; update() } }
}

async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (await condition()) return
    await delay(20)
  }
  assert.fail('Plugin update timed out')
}

test('plugin lifecycle, private files, stale records, occupied ports and multiple instances', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-discovery-'))
  const previous = { ...process.env }
  process.env.HOME = process.env.USERPROFILE = home
  const cleanup = []
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn()
    process.env = previous
    await rm(home, { recursive: true, force: true })
  })
  await assert.rejects(discover(), /未发现/)
  await assert.rejects(discover('https://example.org'), /端口必须/)
  const port = await freePort()
  const first = await start(port)
  cleanup.push(first.dispose)
  const file = join(directory(port), 'connection.json')
  const tokenFile = join(directory(port), 'token')
  const token = await loadToken(directory(port))
  const record = await readFile(file, 'utf8')
  assert.ok(!record.includes(token))
  assert.equal((await discover()).port, port)
  if (process.getuid) {
    await chmod(tokenFile, 0o644)
    await assert.rejects(loadToken(directory(port)), /permissions/)
    await chmod(tokenFile, 0o600)
  }
  await writeFile(tokenFile, '0'.repeat(64))
  await assert.rejects(discover(), /认证失败/)
  await writeFile(tokenFile, token)
  await writeFile(file, JSON.stringify({ ...JSON.parse(record), protocol: 2 }))
  await assert.rejects(discover(), /不兼容/)
  await writeFile(file, record)

  const occupied = await bind()
  cleanup.push(() => occupied.close())
  first.change(occupied.address().port)
  await until(() => first.errors.length)
  assert.equal(first.errors[0].code, 'EADDRINUSE')
  assert.equal((await discover()).port, port)
  const next = await freePort()
  first.change(next)
  await until(() => readFile(file).then(() => false, e => e.code === 'ENOENT'))
  assert.equal((await discover()).port, next)

  // Recreate a record left behind after an abrupt exit.
  await writeFile(file, record, { mode: 0o600 })
  await assert.rejects(discover(String(port)), /过期/)
  let requests = 0
  const other = await bind(port, (req, res) => {
    requests++
    assert.equal(req.headers.authorization, undefined)
    res.writeHead(302, { Location: '/elsewhere' }).end()
  })
  cleanup.push(() => other.close())
  await assert.rejects(discover(String(port)), /占用/)
  assert.equal(requests, 1)
  assert.equal((await discover()).port, next)
  const second = await start(await freePort())
  cleanup.push(second.dispose)
  await assert.rejects(discover(), /多个实例/)
  assert.equal((await discover(String(next))).port, next)
  await first.dispose()
  cleanup.shift()
  await assert.rejects(discover(String(next)), /未发现/)
})
