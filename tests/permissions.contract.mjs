// DSH-503: offline, optional. Run from a checkout outside the OS temp roots.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = name => import(pathToFileURL(join(process.env.DSH_MODULES, '@deepseek-ai', name, 'lib/index.js')))
const { Context } = await load('cordis')
const { SandboxPolicyService } = await load('dsh-sandbox-policy')
const { SandboxedFileSystem } = await load('dsh-fs-sandbox')
const { LocalSandboxProvider } = await load('dsh-sandbox-local')
const { writableRoots } = await load('dsh-sandbox')
const { ApprovalService } = await load('dsh-user-approval')

function fixture(t) {
  const make = parent => {
    const dir = mkdtempSync(join(realpathSync(parent), '.dsh-503-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const dir = make(process.cwd())
  const workspace = join(dir, 'workspace')
  const sibling = join(dir, 'sibling')
  mkdirSync(workspace)
  mkdirSync(sibling)
  const link = join(workspace, 'link')
  symlinkSync(sibling, link, 'dir')
  const ctx = new Context()
  const policy = new SandboxPolicyService(ctx, { mode: 'read-only', workspaceRoot: workspace })
  const ro = policy.resolve()
  const rw = policy.resolve({ mode: 'workspace-write' })
  assert.ok(!writableRoots(rw).some(root => sibling.startsWith(root + sep)), 'Run outside DSH writable temp roots')
  const cases = [
    [ro, workspace, false], [rw, workspace, true], [rw, sibling, false],
    [rw, link, false], [rw, make(tmpdir()), true]
  ]
  return { ctx, workspace, sibling, cases }
}

test('native file tools restrict writes but allow reading a sibling fixture', async t => {
  const { ctx, workspace, sibling, cases } = fixture(t)
  const fs = new SandboxedFileSystem(ctx, { cwd: workspace, diffBasisMaxBytes: 4096 })
  const sample = join(sibling, 'sample')
  writeFileSync(sample, 'fixture-readable')
  assert.ok(JSON.stringify(await fs.readText(await fs.resolve(sample))).includes('fixture-readable'))
  for (const [i, [policy, dir, allowed]] of cases.entries()) {
    const file = join(dir, 'write-' + i)
    const write = fs.writeText(await fs.resolve(file), 'ok', undefined, undefined, policy)
    if (allowed) {
      await write
      assert.equal(readFileSync(file, 'utf8'), 'ok')
    } else {
      await assert.rejects(write, { code: 'FS_SANDBOX_DENIED' })
      assert.equal(existsSync(file), false)
    }
  }
})

test('macOS DSH Seatbelt runs commands and restricts their file effects', { skip: process.platform !== 'darwin' }, async t => {
  const { ctx, workspace, cases } = fixture(t)
  const sandbox = new LocalSandboxProvider(ctx, { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 3000 })
  for (const [i, [policy, dir, allowed]] of cases.entries()) {
    const file = join(dir, 'write-' + i)
    const { argv, enforcement } = await sandbox.confine(['/bin/sh', '-c', 'printf started; printf ok > "$1"', 'probe', file], policy)
    assert.equal(enforcement, 'full')
    const result = spawnSync(argv[0], argv.slice(1), { cwd: workspace, encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.stdout, 'started', result.stderr)
    assert.equal(result.status === 0, allowed, result.stderr)
    if (allowed) assert.equal(readFileSync(file, 'utf8'), 'ok')
    else {
      assert.match(result.stderr, /operation not permitted|permission denied/i)
      assert.equal(existsSync(file), false)
    }
  }
})

test('approval service records non-grant outcomes without a desktop answerer', async () => {
  const ctx = new Context()
  const service = new ApprovalService(ctx, { policy: 'ask' })
  const events = []
  const session = { append(type, data) { events.push({ type, data }) } }
  // Stand in for the open turn and its projected session policy only.
  for (const [policy, signal, expected] of [
    ['ask', undefined, 'unavailable'], ['never', undefined, 'rejected'], ['ask', AbortSignal.abort(), 'cancelled']
  ]) {
    service.approvalProjectionHandle = { stateOf: () => ({ turnOpen: true, policy }) }
    const outcome = await service.request({ agent: { session }, toolName: 'fixture', signal })
    assert.equal(outcome, expected)
    const [asked, decided] = events.splice(0)
    assert.equal(asked.type, 'approval/asked')
    assert.equal(decided.type, 'approval/decided')
    assert.equal(asked.data.id, decided.data.id)
    assert.equal(decided.data.outcome, expected)
  }
})
