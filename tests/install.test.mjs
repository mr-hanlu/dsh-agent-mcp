import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { symlinkSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { clientStatus, manage } from '../build/install.js'
import { jsonConfig } from '../build/targets.js'

const original = '# keep this comment\n[mcp_servers.other]\ncommand = "other"\n'
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh install-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'custom codex')
  mkdirSync(root)
  const config = join(root, 'config.toml')
  const skill = join(home, '.agents/skills/dsh-delegate')
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: root, PATH: home, DSH_AGENT_TOKEN: 'never-write-this' }
  const run = (args, success = true, extra = []) => {
    const result = spawnSync(process.execPath, [...extra, 'build/cli.js', ...args.split(' ')], { env, encoding: 'utf8', timeout: 10000 })
    assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr)
    assert.ok(!(result.stdout + result.stderr).includes(env.DSH_AGENT_TOKEN))
    return result.stdout + result.stderr
  }
  return { home, root, config, skill, run }
}

test('setup, idempotence, port update, backup and scoped uninstall', t => {
  const { root, config, skill, run } = sandbox(t)
  writeFileSync(config, original)
  run('setup codex')
  const first = readFileSync(config, 'utf8')
  assert.ok(first.startsWith(original))
  assert.ok(!first.includes('never-write-this'))
  assert.equal(parse(first).mcp_servers.dsh_agent.command, process.execPath)
  assert.deepEqual(parse(first).mcp_servers.dsh_agent.args, [resolve('build/cli.js'), 'connect'])
  for (const file of ['SKILL.md', 'references/examples.md', 'references/recovery.md', 'agents/openai.yaml']) {
    assert.deepEqual(readFileSync(join(skill, file)), readFileSync(join('skills/dsh-delegate', file)))
  }
  assert.match(run('setup codex'), /无需更改/)
  assert.equal(readFileSync(config, 'utf8'), first)
  const dir = join(root, 'dsh-agent-mcp')
  const backups = readdirSync(dir).filter(n => n.startsWith('backup-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(dir, backups[0], 'config.toml'), 'utf8'), original)
  run('update --port 47822')
  assert.deepEqual(parse(readFileSync(config, 'utf8')).mcp_servers.dsh_agent.args.slice(-2), ['--port', '47822'])
  const addition = '\n[features]\nexample = true\n'
  writeFileSync(config, addition, { flag: 'a' })
  run('uninstall')
  assert.equal(readFileSync(config, 'utf8'), original + addition)
  assert.ok(!existsSync(skill))
  assert.match(run('uninstall'), /尚未安装/)
})

test('unknown entries, same-name skills and user changes are preserved', t => {
  const { config, skill, run } = sandbox(t)
  const conflict = '[mcp_servers."dsh_agent"]\ncommand = "mine"'
  writeFileSync(config, conflict)
  assert.match(run('setup codex', false), /冲突/)
  assert.equal(readFileSync(config, 'utf8'), conflict)
  writeFileSync(config, original)
  mkdirSync(skill, { recursive: true })
  assert.match(run('setup codex', false), /冲突/)
  rmSync(skill, { recursive: true })
  run('setup codex')
  const first = readFileSync(config, 'utf8')
  writeFileSync(config, first.replace('65', '72'))
  assert.match(run('setup codex'), /无需更改/)
  writeFileSync(config, first.replace('connect', 'different'))
  assert.match(run('update', false), /已改变/)
  writeFileSync(config, first)
  writeFileSync(join(skill, 'notes.txt'), 'user notes')
  assert.match(run('uninstall', false), /已改变/)
  assert.equal(readFileSync(join(skill, 'notes.txt'), 'utf8'), 'user notes')
  assert.equal(readFileSync(config, 'utf8'), first)
})

test('failure committing the manifest restores config and the previous skill', t => {
  const { home, root, config, skill, run } = sandbox(t)
  run('setup codex')
  const before = readFileSync(config)
  const manifest = join(root, 'dsh-agent-mcp/install.json')
  const state = readFileSync(manifest)
  const inject = join(home, 'failure.cjs')
  writeFileSync(inject, `
    const fs = require('node:fs')
    const rename = fs.renameSync
    fs.renameSync = (src, dest) => {
      if (dest.endsWith('install.json')) throw new Error('simulated failure')
      return rename(src, dest)
    }
    require('node:module').syncBuiltinESMExports()
  `)
  assert.match(run('update --port 47822', false, ['--require', inject]), /已回滚/)
  assert.deepEqual(readFileSync(config), before)
  assert.deepEqual(readFileSync(manifest), state)
  assert.ok(existsSync(join(skill, 'SKILL.md')))
  assert.match(run('setup codex'), /无需更改/)
})

test('five clients can coexist, update and uninstall independently', t => {
  const { home, config, skill, run } = sandbox(t)
  const targets = [
    ['codex', config, skill],
    ['claude', '.claude.json', '.claude/skills'],
    ['cursor', '.cursor/mcp.json', '.cursor/skills'],
    ['opencode', '.config/opencode/opencode.jsonc', '.config/opencode/skills'],
    ['antigravity', '.gemini/config/mcp_config.json', '.gemini/config/skills']
  ].map(([id, file, dir]) => ({ id, file: resolve(home, file), skill: id === 'codex' ? skill : join(home, dir, 'dsh-delegate') }))
  const get = ({ id, file }) => {
    const text = readFileSync(file, 'utf8')
    assert.ok(!text.includes('never-write-this'))
    if (id === 'codex') return parse(text).mcp_servers?.dsh_agent
    const data = JSON.parse(text.replace('// preserve', ''))
    assert.equal(data.untouched, 42)
    if (id === 'opencode') {
      assert.ok(text.includes('// preserve'))
      return data.mcp.servers.dsh_agent
    }
    return data.mcpServers.dsh_agent
  }
  for (const item of targets) {
    if (item.id !== 'codex') {
      mkdirSync(join(item.file, '..'), { recursive: true })
      writeFileSync(item.file, item.id === 'opencode' ? '{\n // preserve\n "mcp":{"servers":{}}, "untouched": 42\n}' : '{"untouched":42,"mcpServers":{"other":{"command":"other"}}}')
    }
    run('setup ' + item.id)
    assert.match(run('setup ' + item.id), /无需更改/)
    const server = get(item)
    if (item.id === 'opencode') assert.deepEqual(server.command, [process.execPath, resolve('build/cli.js'), 'connect'])
    else assert.equal(server.command, process.execPath)
    if (item.id === 'claude') assert.equal(server.type, 'stdio')
    assert.ok(existsSync(join(item.skill, 'references/examples.md')))
    run('update ' + item.id + ' --port 50001')
    assert.ok(JSON.stringify(get(item)).includes('50001'))
  }
  for (const item of targets) {
    assert.ok(get(item))
    assert.ok(existsSync(join(item.skill, 'SKILL.md')))
    run('uninstall ' + item.id)
    assert.equal(get(item), undefined)
    assert.ok(!existsSync(item.skill))
  }
})

test('legacy layouts, conflicts and unknown client IDs', t => {
  const { home, run } = sandbox(t)
  const dir = join(home, '.config/opencode')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'opencode.json')
  writeFileSync(file, '{"mcp":{"other":{"type":"local","command":["tool"]}}}')
  run('setup opencode')
  assert.equal(JSON.parse(readFileSync(file)).mcp.dsh_agent.type, 'local')
  const legacy = join(home, '.gemini/antigravity')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'mcp_config.json'), '{}')
  run('setup antigravity')
  assert.ok(existsSync(join(legacy, 'skills/dsh-delegate/SKILL.md')))
  const conflict = '{"mcpServers":{"dsh_agent":{"command":"other"}}}'
  writeFileSync(join(home, '.claude.json'), conflict)
  assert.match(run('setup claude-code', false), /冲突/)
  assert.equal(readFileSync(join(home, '.claude.json'), 'utf8'), conflict)
  run('setup ../other', false)
})

test('doctor accepts a linked plugin and registered Node, but detects broken or redirected paths', { skip: process.platform === 'win32' }, t => {
  const { home, root, config, run } = sandbox(t)
  run('setup codex')
  const manifest = join(root, 'dsh-agent-mcp/install.json')
  const original = JSON.parse(readFileSync(manifest))
  const linked = join(home, 'linked-plugin')
  const node = join(home, 'node')
  symlinkSync(process.cwd(), linked, 'dir')
  symlinkSync(process.execPath, node)
  const state = { ...original, node, cli: join(linked, 'build/cli.js') }
  const text = readFileSync(config, 'utf8').replace(original.cli, state.cli).replace(original.node, node)
  writeFileSync(config, text)
  writeFileSync(manifest, JSON.stringify(state))
  // No Host runs in this sandbox. Doctor must reach discovery without rewriting the registration.
  assert.match(run('doctor codex', false), /未发现实例/)
  assert.equal(readFileSync(config, 'utf8'), text)
  assert.deepEqual(JSON.parse(readFileSync(manifest)), state)
  rmSync(node)
  assert.match(run('doctor codex', false), /Node 缺失或不可执行/)
  symlinkSync('/bin/sh', node)
  assert.match(run('doctor codex', false), /Node 路径无效/)
  rmSync(linked)
  assert.match(run('doctor codex', false), /代理入口缺失/)
  mkdirSync(join(linked, 'build'), { recursive: true })
  writeFileSync(state.cli, 'throw Error()')
  assert.match(run('doctor codex', false), /代理入口已变化/)
})

function management(t) {
  const { home, root, config, skill } = sandbox(t)
  const env = process.env
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME']
  const before = keys.map(key => env[key])
  function set(values) {
    keys.forEach((key, i) => {
      if (values[i] === undefined) delete env[key]
      else env[key] = values[i]
    })
  }
  t.after(() => set(before))
  set([home, home, root])
  assert.equal(homedir(), home)
  function act(action, id = 'codex', port) {
    if (action !== 'status') manage(action, id, port)
    return clientStatus().find(row => row.id === id)
  }
  return { home, root, config, skill, act }
}

test('Codex preserves client options, nested approvals and other tables without installation comments', t => {
  const { config, act } = management(t)
  act('setup')
  const other = '[mcp_servers.dsh_agent_extra]\ncommand = "keep"\n'
  const text = readFileSync(config, 'utf8').replace(/^# .*$/gm, '').replace('65', '99')
    .replace('[mcp_servers.dsh_agent]', '[mcp_servers."dsh_agent"]\nenabled = true')
  writeFileSync(config, original + text + '\n[mcp_servers.dsh_agent.tools.test]\napproval_mode = "prompt"\n' + other)
  assert.equal(act('status').mcp, 'ready')
  assert.equal(act('disable').mcp, 'disabled')
  assert.equal(act('update', 'codex', '48300').mcp, 'disabled')
  const entry = parse(readFileSync(config, 'utf8')).mcp_servers.dsh_agent
  assert.equal(entry.enabled, false)
  assert.equal(entry.tool_timeout_sec, 99)
  assert.equal(entry.tools.test.approval_mode, 'prompt')
  assert.equal(act('enable').mcp, 'ready')
  act('uninstall')
  const after = readFileSync(config, 'utf8')
  assert.ok(after.includes(original) && after.includes(other))
  assert.ok(!parse(after).mcp_servers.dsh_agent)
})

test('JSON clients preserve options, other services and disabled state across updates and repairs', t => {
  const { home, act } = management(t)
  for (const [id, path, kind] of [
    ['claude', '.claude.json', 'park'], ['cursor', '.cursor/mcp.json', 'park'],
    ['opencode', '.config/opencode/opencode.json', 'enabled'],
    ['opencode', '.config/opencode/opencode.json', 'disabled'],
    ['antigravity', '.gemini/config/mcp_config.json', 'disabled']
  ]) {
    const file = join(home, path)
    mkdirSync(join(file, '..'), { recursive: true })
    const servers = { other: { command: 'keep' } }
    const data = id === 'opencode' ? { mcp: kind === 'disabled' ? { servers } : servers } : { mcpServers: servers }
    writeFileSync(file, JSON.stringify(data))
    const readServers = () => {
      const obj = JSON.parse(readFileSync(file))
      const result = obj.mcpServers ?? obj.mcp.servers ?? obj.mcp
      assert.deepEqual(result.other, servers.other)
      return result
    }
    act('setup', id)
    const obj = JSON.parse(readFileSync(file))
    const entry = (obj.mcpServers ?? obj.mcp.servers ?? obj.mcp).dsh_agent
    entry.custom = { retained: true }
    writeFileSync(file, JSON.stringify(obj))
    assert.equal(act('disable', id).mcp, 'disabled')
    assert.equal(act('update', id, '48501').mcp, 'disabled')
    if (kind === 'park') assert.equal(readServers().dsh_agent, undefined)
    else assert.equal(readServers().dsh_agent[kind], kind === 'disabled')
    assert.equal(act('enable', id).mcp, 'ready')
    assert.deepEqual(readServers().dsh_agent.custom, entry.custom)
    writeFileSync(file, readFileSync(file, 'utf8').replace('48501', '48502'))
    assert.equal(act('status', id).mcp, 'conflict')
    assert.equal(act('repair', id).mcp, 'ready')
    assert.ok(JSON.stringify(readServers().dsh_agent).includes('48501'))
    act('uninstall', id)
    assert.equal(readServers().dsh_agent, undefined)
  }
})

test('repair recovers missing Skill and broken manifest; empty and invalid files differ', t => {
  const { home, root, skill, act, config } = management(t)
  const dir = join(home, '.gemini/config')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, '  \n')
  assert.equal(act('setup', 'antigravity').mcp, 'ready')
  writeFileSync(file, '{"other":')
  assert.equal(act('status', 'antigravity').mcp, 'invalid')
  assert.throws(() => act('repair', 'antigravity'), /无效/)
  assert.equal(readFileSync(file, 'utf8'), '{"other":')
  act('setup')
  rmSync(skill, { recursive: true })
  assert.equal(act('repair').skill, 'ready')
  writeFileSync(join(root, 'dsh-agent-mcp/install.json'), '{')
  assert.equal(act('repair').mcp, 'ready')
  writeFileSync(config, original)
  assert.equal(act('repair').mcp, 'ready')
  assert.ok(readFileSync(config, 'utf8').startsWith(original))
})

test('removing a JSONC registration leaves adjacent comments and unrelated formatting intact', () => {
  const other = '// keep this note\n    "other" : { "command" : "keep" }'
  for (const body of ['"dsh_agent": {},\n    ' + other, other + ', "dsh_agent": {}', other + ', "dsh_agent": {},']) {
    const result = jsonConfig('cursor', '{ "mcpServers": {\n    ' + body + '\n} }').render(undefined)
    assert.ok(result.includes(other))
    assert.ok(!result.includes('dsh_agent'))
  }
})
