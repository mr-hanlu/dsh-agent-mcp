import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { statSync, chmodSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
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
  const rule = join(root, 'AGENTS.md')
  writeFileSync(rule, 'manual replacement')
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
  assert.equal(readFileSync(rule, 'utf8'), 'manual replacement')
  run('update')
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
    if (item.id === 'codex') assert.ok(!existsSync(item.file))
    else assert.equal(get(item), undefined)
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

test('guidance follows the client lifecycle and preserves surrounding instructions', t => {
  const { home, root, act } = management(t)
  for (const [id, file] of [
    ['codex', join(root, 'AGENTS.md')],
    ['claude', join(home, '.claude/rules/dsh-delegate.md')],
    ['opencode', join(home, '.config/opencode/AGENTS.md')],
    ['antigravity', join(home, '.gemini/config/AGENTS.md')]
  ]) {
    mkdirSync(join(file, '..'), { recursive: true })
    const initial = '# Rules\r\n保留这一行'
    writeFileSync(file, initial)
    assert.equal(act('setup', id).guidance, 'ready')
    const installed = readFileSync(file, 'utf8')
    assert.ok(installed.startsWith(initial + '\r\n'))
    assert.match(installed, /load the dsh-delegate skill/)
    assert.doesNotMatch(installed, /(?<!\r)\n/)
    for (const action of ['setup', 'update', 'repair']) {
      act(action, id)
      assert.equal(readFileSync(file, 'utf8'), installed)
    }
    assert.equal(act('disable', id).guidance, 'disabled')
    act('update', id)
    assert.equal(readFileSync(file, 'utf8'), initial)
    act('enable', id)
    assert.equal(readFileSync(file, 'utf8'), installed)
    writeFileSync(file, 'More rules\r\n', { flag: 'a' })
    act('uninstall', id)
    assert.equal(readFileSync(file, 'utf8'), initial + '\r\nMore rules\r\n')
  }
  assert.equal(act('setup', 'cursor').guidance, 'mcp')
  assert.ok(!existsSync(join(home, '.cursor/rules')))
  act('uninstall', 'cursor')
})

test('guidance upgrades old installs, restores missing blocks and removes only owned files', t => {
  const { root, act } = management(t)
  const file = join(root, 'AGENTS.md')
  const manifest = join(root, 'dsh-agent-mcp/install.json')
  act('setup')
  const data = JSON.parse(readFileSync(manifest))
  delete data.guidance
  writeFileSync(manifest, JSON.stringify(data))
  rmSync(file)
  assert.equal(act('status').stale, true)
  assert.equal(act('update').guidance, 'ready')
  rmSync(file)
  assert.equal(act('repair').guidance, 'ready')
  act('disable')
  assert.ok(!existsSync(file))
  act('enable')
  act('uninstall')
  assert.ok(!existsSync(file))
  writeFileSync(file, '')
  act('setup')
  act('uninstall')
  assert.equal(readFileSync(file, 'utf8'), '')
})

test('Codex override wins and edited or malformed guidance is never overwritten', t => {
  const { root, act, config } = management(t)
  const override = join(root, 'AGENTS.override.md')
  writeFileSync(override, 'personal\n')
  act('setup')
  assert.ok(!existsSync(join(root, 'AGENTS.md')))
  const valid = readFileSync(override, 'utf8')
  const saved = readFileSync(config)
  for (const modified of [valid + valid, valid.replace('load the', 'edited'), '<!-- dsh-agent-mcp:begin broken -->']) {
    writeFileSync(override, modified)
    for (const action of ['update', 'repair', 'uninstall']) assert.throws(() => act(action), /委派引导/)
    assert.equal(readFileSync(override, 'utf8'), modified)
    assert.deepEqual(readFileSync(config), saved)
  }
  writeFileSync(override, valid)
  act('uninstall')
  assert.equal(readFileSync(override, 'utf8'), 'personal\n')
})

test('OpenCode keeps Claude fallback intact', t => {
  const { home, act } = management(t)
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude/CLAUDE.md'), 'keep')
  assert.equal(act('setup', 'opencode').guidance, 'mcp')
  assert.ok(!existsSync(join(home, '.config/opencode/AGENTS.md')))
  act('uninstall', 'opencode')
})

test('all clients remove newly created configuration and retain exact existing files', t => {
  const { home, config, act } = management(t)
  for (const [id, path] of [
    ['codex', config], ['claude', '.claude.json'], ['cursor', '.cursor/mcp.json'],
    ['opencode', '.config/opencode/opencode.json'], ['antigravity', '.gemini/config/mcp_config.json']
  ]) {
    const file = resolve(home, path)
    for (const input of [undefined, '', '  \r\n', '\uFEFF', ...(id === 'codex'
      ? ['\uFEFF# keep\r\nkey = 1', '# comment']
      : ['{}', '{"mcpServers": {}}', '\uFEFF{\r\n "other" : true\r\n}', '{"mcp":{"timeout":30}}'])]) {
      if (input !== undefined) writeFileSync(file, input)
      act('setup', id)
      act('disable', id)
      act('enable', id)
      act('update', id, '48121')
      act('uninstall', id)
      if (input === undefined) assert.ok(!existsSync(file), id)
      else assert.equal(readFileSync(file, 'utf8'), input, id)
    }
  }
})

test('uninstall preserves new settings, comments, trailing commas and user-created services', t => {
  const { home, config, act } = management(t)
  writeFileSync(config, 'foo = 1')
  act('setup')
  writeFileSync(config, '[new]\nx = 1\n', { flag: 'a' })
  act('uninstall')
  assert.equal(readFileSync(config, 'utf8'), 'foo = 1\n[new]\nx = 1\n')
  const file = join(home, '.cursor/mcp.json')
  mkdirSync(join(home, '.cursor'))
  const input = '{ "mine": true /* note */, }'
  writeFileSync(file, input)
  act('setup', 'cursor')
  act('uninstall', 'cursor')
  assert.equal(readFileSync(file, 'utf8'), input)
  act('setup', 'cursor')
  writeFileSync(file, readFileSync(file, 'utf8').replace('"dsh_agent"', '/* keep */ "other": {}, "dsh_agent"'))
  act('uninstall', 'cursor')
  assert.match(readFileSync(file, 'utf8'), /\/\* keep \*\/ "other": \{\}/)
  act('setup', 'claude')
  act('disable', 'claude')
  act('uninstall', 'claude')
  assert.ok(!existsSync(join(home, '.claude.json')))
})

test('Codex moves guidance when effective rules change, never recreates a deleted override', t => {
  const { root, act } = management(t)
  const file = join(root, 'AGENTS.md')
  const override = join(root, 'AGENTS.override.md')
  writeFileSync(file, '\uFEFF中文\r\n')
  act('setup')
  writeFileSync(override, 'custom')
  assert.equal(act('status').stale, true)
  act('update')
  assert.equal(readFileSync(file, 'utf8'), '\uFEFF中文\r\n')
  assert.match(readFileSync(override, 'utf8'), /dsh-agent-mcp:begin/)
  rmSync(override)
  assert.equal(act('status').stale, true)
  act('update')
  assert.ok(!existsSync(override))
  assert.match(readFileSync(file, 'utf8'), /dsh-agent-mcp:begin/)
  act('uninstall')
  assert.equal(readFileSync(file, 'utf8'), '\uFEFF中文\r\n')
})

test('POSIX file permissions survive restrictive umask on install, update and uninstall', { skip: process.platform === 'win32' }, t => {
  const { root, config, act } = management(t)
  const rules = join(root, 'AGENTS.md')
  for (const f of [rules, config]) {
    writeFileSync(f, '# existing\n')
    chmodSync(f, 0o664)
  }
  const before = process.umask(0o077)
  try {
    for (const action of ['setup', 'disable', 'enable', 'update', 'uninstall']) {
      act(action)
      for (const f of [rules, config]) assert.equal(statSync(f).mode & 0o777, 0o664)
    }
  } finally { process.umask(before) }
})

test('edits during staging survive and other files roll back', t => {
  const { root, home, config, skill, run } = sandbox(t)
  const file = join(root, 'AGENTS.md')
  const inject = join(home, 'concurrent.cjs')
  writeFileSync(file, 'before')
  writeFileSync(config, original)
  writeFileSync(inject, `
    const fs = require('node:fs')
    const write = fs.writeFileSync
    fs.writeFileSync = (path, ...args) => {
      write(path, ...args)
      if (path.startsWith(${JSON.stringify(file + '.')})) write(${JSON.stringify(file)}, 'other editor')
    }
    require('node:module').syncBuiltinESMExports()
  `)
  assert.match(run('setup codex', false, ['--require', inject]), /文件发生变化/)
  assert.equal(readFileSync(file, 'utf8'), 'other editor')
  assert.equal(readFileSync(config, 'utf8'), original)
  assert.ok(!existsSync(skill))
})

test('missing components can be disconnected without reinstalling them', t => {
  const { config, root, act, skill } = management(t)
  act('setup')
  rmSync(skill, { recursive: true })
  rmSync(config)
  assert.equal(act('status').removable, true)
  act('uninstall')
  assert.ok(!existsSync(config))
  assert.ok(!existsSync(join(root, 'AGENTS.md')))
  assert.ok(!existsSync(join(root, 'dsh-agent-mcp/install.json')))
})

test('failed override migration rolls back both guidance files and keeps custom MCP formatting', t => {
  const { root, config, home, run } = sandbox(t)
  const file = join(root, 'AGENTS.md')
  const override = join(root, 'AGENTS.override.md')
  writeFileSync(file, 'personal')
  run('setup codex')
  const installed = readFileSync(file)
  const customized = readFileSync(config, 'utf8').replace('65', '65 # keep during migration')
  writeFileSync(config, customized)
  writeFileSync(override, 'override')
  const inject = join(home, 'migration.cjs')
  writeFileSync(inject, `
    const fs = require('node:fs')
    const rename = fs.renameSync
    fs.renameSync = (src, dest) => {
      if (dest.endsWith('install.json')) throw new Error('fail last write')
      return rename(src, dest)
    }
    require('node:module').syncBuiltinESMExports()
  `)
  assert.match(run('update codex', false, ['--require', inject]), /已回滚/)
  assert.deepEqual(readFileSync(file), installed)
  assert.equal(readFileSync(override, 'utf8'), 'override')
  run('update codex')
  assert.equal(readFileSync(config, 'utf8'), customized)
  run('uninstall codex')
  assert.equal(readFileSync(override, 'utf8'), 'override')
  assert.equal(readFileSync(file, 'utf8'), 'personal')
})

test('legacy manifest never authorizes removal of an empty file or parent container', t => {
  const { home, act } = management(t)
  const manifest = join(home, '.dsh/dsh-agent-mcp/clients/claude/install.json')
  act('setup', 'claude')
  const state = JSON.parse(readFileSync(manifest))
  delete state.origin
  writeFileSync(manifest, JSON.stringify(state))
  act('update', 'claude')
  act('uninstall', 'claude')
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude.json'))), { mcpServers: {} })
})

test('updating chat mode guidance preserves global rules and ships the current skill', t => {
  const { root, skill, config, act } = management(t)
  const rules = join(root, 'AGENTS.md')
  const personal = 'Personal rules\n'
  writeFileSync(rules, personal)
  act('setup')
  const manifest = join(root, 'dsh-agent-mcp/install.json')
  const originalConfig = readFileSync(config)
  const previous = '<!-- dsh-agent-mcp:begin existing -->\nPrevious managed guidance\n<!-- dsh-agent-mcp:end -->\n'
  const state = JSON.parse(readFileSync(manifest))
  state.guidance.digest = createHash('sha256').update(previous).digest('hex')
  writeFileSync(manifest, JSON.stringify(state))
  writeFileSync(rules, personal + previous + 'Later notes\n')
  assert.equal(act('status').stale, true)
  assert.equal(act('update').stale, false)
  assert.match(readFileSync(rules, 'utf8'), /proactive, balanced or manual\noverrides in this chat only/)
  const instructions = readFileSync(join(skill, 'SKILL.md'), 'utf8')
  assert.match(instructions, /单次要求优先于当前对话/)
  assert.match(instructions, /新对话从“跟随 DSH 默认”开始/)
  assert.deepEqual(readFileSync(config), originalConfig)
  act('uninstall')
  assert.equal(readFileSync(rules, 'utf8'), personal + 'Later notes\n')
})
