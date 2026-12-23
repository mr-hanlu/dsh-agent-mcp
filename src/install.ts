import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync, statSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { clients, target, jsonConfig, jsonEntry, type Target, type ClientId } from './targets.js'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { codexConfig } from './codex-config.js'
import { z } from 'zod'
import { Diagnostic, validPort } from './connection.js'

const source = fileURLToPath(new URL('../skills/dsh-delegate/', import.meta.url))
const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
const schema = z.object({
  format: z.literal(1), parked: z.record(z.string(), z.unknown()).optional(), node: z.string(), cli: z.string(), skill: z.string(),
  config: z.string().optional(), digest: z.string(), port: z.string().refine(validPort).optional()
})
type State = z.infer<typeof schema>
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

export function codexVersion() {
  const commands = ['codex']
  if (process.platform === 'darwin') commands.push(
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex')
  for (const command of commands) {
    try {
      const result = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
      if (/^codex-cli [\w.+-]+$/.test(result.trim())) return result.trim()
    } catch { /* Try the desktop bundle when the PATH launcher is unavailable. */ }
  }
  return '未检测到可运行的 Codex CLI，请确认已安装桌面端或 CLI'
}

function read(path: string) {
  const info = stat(path)
  if (!info) return undefined
  if (!info.isFile()) throw new Diagnostic('目标不是普通文件，已停止')
  return readFileSync(path, 'utf8')
}

function digest(dir: string) {
  const hash = createHash('sha256')
  function visit(path: string) {
    if (!stat(path)?.isDirectory()) throw new Diagnostic('Skill 目录缺失或为链接，已停止')
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name)
      const info = lstatSync(child)
      hash.update(JSON.stringify(name))
      if (info.isDirectory()) {
        hash.update('[')
        visit(child)
        hash.update(']')
      } else if (info.isFile()) hash.update(createHash('sha256').update(readFileSync(child)).digest())
      else throw new Diagnostic('Skill 包含链接或特殊文件，已停止')
    }
  }
  visit(dir)
  return hash.digest('hex')
}

type Entry = Record<string, unknown>
const remoteKeys = ['url', 'serverUrl', 'httpUrl', 'transport', 'headers', 'headersHelper', 'oauth', 'bearer_token_env_var']
function registration(id: ClientId, state: State): Entry {
  const args = [state.cli, 'connect', ...(state.port ? ['--port', state.port] : [])]
  return jsonEntry(id, state.node, args)
}

function inspect(paths: Target) {
  const { id, config, skill, stateFile, alternate } = paths
  const raw = read(stateFile)
  const original = read(config)
  const file = id === 'codex' ? codexConfig(original ?? '') : jsonConfig(id, original)
  let state: State | undefined
  if (raw !== undefined) {
    try { state = schema.parse(JSON.parse(raw)) } catch { /* Repair can rebuild a broken manifest. */ }
  }
  const park = id === 'claude' || id === 'cursor'
  const saved = park ? state?.parked : undefined
  const existing = file.existing === undefined ? saved : file.existing
  const current: Entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const expected = state && registration(id, state)
  const matches = expected && current.command !== undefined &&
    isDeepStrictEqual(current.command, expected.command) && isDeepStrictEqual(current.args, expected.args) &&
    (current.type ?? 'stdio') === (expected.type ?? 'stdio') &&
    !remoteKeys.some(key => key in current && !(key === 'transport' && current[key] === 'stdio'))
  const negative = id === 'antigravity' || (id === 'opencode' && 'nested' in file && file.nested)
  const off = saved !== undefined || current.disabled === true || current.enabled === false
  const mcp = !state ? existing === undefined && raw === undefined ? 'missing' : 'conflict'
    : (state.config ?? config) !== config || !matches || (saved && file.existing !== undefined) ? 'conflict'
    : off ? 'disabled' : 'ready'
  const info = stat(skill)
  if (info && !info.isDirectory()) throw new Diagnostic('Skill 路径不是普通目录，请检查 ' + skill)
  const fingerprint = info && digest(skill)
  const skillStatus = !state ? info || (alternate && stat(alternate)) ? 'conflict' : 'missing'
    : state.skill === skill && fingerprint === state.digest ? 'ready' : 'conflict'
  const error = raw !== undefined && !state ? '安装记录损坏'
    : mcp === 'conflict' ? !state ? '已有同名 MCP，缺少安装记录' : existing === undefined ? 'MCP 条目缺失' : 'MCP 启动配置与安装记录不一致'
    : skillStatus === 'conflict' ? info ? '同名 Skill 已存在或内容已修改' : 'Skill 缺失或路径已变化' : undefined

  function render(next?: State, enabled = !off) {
    if (!next) return file.render(undefined)
    const value: Entry = { ...current, ...registration(id, next) }
    for (const key of remoteKeys) if (key !== 'transport' || value[key] !== 'stdio') delete value[key]
    if (id === 'opencode') delete value.args
    else if (value.type !== 'stdio') delete value.type
    if (id === 'codex') value.tool_timeout_sec ??= 65
    if (park) {
      if (enabled) {
        if ('disabled' in value) value.disabled = false
        if ('enabled' in value) value.enabled = true
      }
      if (!enabled) next.parked = value
      else delete next.parked
      return file.render(enabled ? value : undefined)
    }
    const flag = negative ? 'disabled' : 'enabled'
    if (!enabled || 'enabled' in value || 'disabled' in value) {
      delete value[negative ? 'enabled' : 'disabled']
      value[flag] = negative ? !enabled : enabled
    }
    return file.render(value)
  }
  return { original, state, mcp, skillStatus, render, fingerprint, raw, error }
}
function checked(paths: Target) {
  const view = inspect(paths)
  if (view.mcp === 'conflict' || view.skillStatus === 'conflict') {
    throw new Diagnostic(view.state ? '托管配置或 Skill 已改变，请先备份并核对，未覆盖' : '已有非本工具管理的 dsh_agent 或 dsh-delegate，请先手动处理冲突')
  }
  return view
}

function runtime() {
  if (!process.versions.electron) return process.execPath
  const resources = (process as NodeJS.Process & { resourcesPath: string }).resourcesPath
  const node = join(resources, 'runtime/primary-runtime/dependencies/node', process.platform === 'win32' ? 'node.exe' : 'bin/node')
  if (!stat(node)?.isFile()) throw new Diagnostic('未找到独立 Node，请使用终端安装')
  return node
}

// DSH can link the plugin directory and register its bundled Node, while
// doctor runs from the checkout under a different Node installation.
function installationIssue(state: State) {
  try {
    if (!isAbsolute(state.cli) || realpathSync(state.cli) !== realpathSync(cli)) return '代理入口已变化'
    accessSync(state.cli, constants.R_OK)
  } catch { return '代理入口缺失或不可读' }
  try {
    if (!isAbsolute(state.node) || !statSync(state.node).isFile()) return '已注册的 Node 路径无效'
    const executable = realpathSync(state.node)
    if (executable !== realpathSync(process.execPath) && !/^node(?:\.exe)?$/i.test(basename(executable))) {
      return '已注册的 Node 路径无效'
    }
    accessSync(state.node, constants.X_OK)
  } catch { return '已注册的 Node 缺失或不可执行' }
  if (state.digest !== digest(source)) return 'Skill 有新版本'
}

export function clientStatus() {
  return clients.map(id => {
    let config = ''
    try {
      const paths = target(id)
      config = paths.config
      const { state, mcp, skillStatus, error } = inspect(paths)
      const stale = !!state && !!installationIssue(state)
      return { id, mcp, skill: skillStatus, stale, error }
    } catch (e) {
      return { id, mcp: 'invalid', skill: 'unknown', error: [e instanceof Diagnostic ? e.message : '无法读取客户端配置', config].filter(Boolean).join(' · ') }
    }
  })
}

export function installed(id: ClientId) {
  const { state, mcp } = checked(target(id))
  if (mcp === 'disabled') throw new Diagnostic('MCP 已禁用，请先启用')
  const issue = state && installationIssue(state)
  if (issue) throw new Diagnostic(issue + '，请执行 update ' + id)
  return state
}

function atomic(path: string, text: string) {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } finally { rmSync(tmp, { force: true }) }
}

export function manage(action: 'setup' | 'update' | 'uninstall' | 'enable' | 'disable' | 'repair', id: ClientId, port?: string) {
  const paths = target(id)
  const { managed, config, skill, stateFile } = paths
  mkdirSync(managed, { recursive: true, mode: 0o700 })
  if (!stat(managed)?.isDirectory()) throw new Diagnostic('安装记录目录异常')
  const lock = join(managed, 'install.lock')
  try { mkdirSync(lock) } catch { throw new Diagnostic('安装目录已锁定，请检查其他安装进程和 install.lock') }
  try {
    const { original, render, state, raw, fingerprint } = action === 'repair' ? inspect(paths) : checked(paths)
    const toggle = action === 'enable' || action === 'disable'
    if (!state && toggle) throw new Diagnostic('请先接入客户端')
    if (!state && action === 'uninstall') return '尚未安装'
    if (!state && action === 'update') throw new Diagnostic('请先执行 setup ' + id)
    const next: State | undefined = action === 'uninstall' ? undefined : toggle && state ? { ...state } : {
      format: 1, node: runtime(), cli, skill, config, digest: digest(source), port: port ?? state?.port
    }
    if (!toggle && action !== 'repair' && state && next && isDeepStrictEqual(state, schema.parse(JSON.parse(JSON.stringify(next))))) return '已安装，无需更改'
    const result = render(next, toggle ? action === 'enable' : undefined)
    const changeSkill = !toggle && (!next || fingerprint !== next.digest)
    const changeConfig = result !== (original ?? '')
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 })
    const backup = mkdtempSync(join(managed, 'backup-'))
    if (original !== undefined) writeFileSync(join(backup, basename(config)), original, { mode: 0o600 })
    if (raw !== undefined) cpSync(stateFile, join(backup, 'install.json'))
    if (changeSkill && fingerprint) cpSync(skill, join(backup, 'dsh-delegate'), { recursive: true })
    mkdirSync(dirname(skill), { recursive: true })
    const stage = mkdtempSync(join(dirname(skill), '.dsh-install-'))
    const old = join(stage, 'old')
    const fresh = join(stage, 'new')
    let configChanged = false, skillChanged = false, retainStage = false
    try {
      if (next && changeSkill) {
        cpSync(source, fresh, { recursive: true })
        if (digest(fresh) !== next.digest || !read(join(fresh, 'SKILL.md'))) throw new Diagnostic('Skill 复制验证失败')
      }
      if (read(config) !== original || read(stateFile) !== raw || (stat(skill) && digest(skill)) !== fingerprint) throw new Diagnostic('安装期间文件发生变化')
      if (changeSkill && fingerprint) renameSync(skill, old)
      if (next && changeSkill) { renameSync(fresh, skill); skillChanged = true }
      if (changeConfig) {
        atomic(config, result)
        configChanged = true
      }
      if (next) atomic(stateFile, JSON.stringify(next))
      else rmSync(stateFile)
    } catch (error) {
      try {
        if (configChanged && read(config) !== result) throw new Diagnostic('配置已被其他程序修改')
        if (configChanged) original === undefined ? rmSync(config) : atomic(config, original)
        if (skillChanged) renameSync(skill, fresh)
        if (stat(old)) renameSync(old, skill)
      } catch { retainStage = true; throw new Diagnostic('回滚异常，请检查备份 ' + backup + ' 和暂存目录 ' + stage) }
      throw error instanceof Diagnostic ? error : new Diagnostic('安装操作失败，已回滚。备份 ' + backup)
    } finally {
      if (!retainStage) {
        rmSync(stage, { recursive: true, force: true })
      }
    }
    if (toggle) return (action === 'enable' ? '已启用 ' : '已禁用 ') + id
    return (next ? '已配置 dsh_agent 和 dsh-delegate，请重启 ' + id : '已卸载 ' + id + ' 集成') + '。备份 ' + backup
  } finally { rmSync(lock, { recursive: true, force: true }) }
}
