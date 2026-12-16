import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync, statSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { clients, target, jsonConfig, jsonEntry, type Target, type ClientId } from './targets.js'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'
import { z } from 'zod'
import { Diagnostic, validPort } from './connection.js'

const source = fileURLToPath(new URL('../skills/dsh-delegate/', import.meta.url))
const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
const schema = z.object({
  format: z.literal(1), node: z.string(), cli: z.string(), skill: z.string(),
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

function entry(state: State) {
  return { command: state.node, args: [state.cli, 'connect', ...(state.port ? ['--port', state.port] : [])], tool_timeout_sec: 65 }
}
function block(state: State) {
  return '\n# BEGIN dsh-agent-mcp\n[mcp_servers.dsh_agent]\n' + stringify(entry(state)).trimEnd() + '\n# END dsh-agent-mcp\n'
}
function toml(text: string) {
  try { return parse(text) as { mcp_servers?: Record<string, unknown> } }
  catch { throw new Diagnostic('无法安全解析 config.toml，请检查 TOML 语法和同名配置') }
}

function definition(id: ClientId, state: State) {
  const { command, args } = entry(state)
  return id === 'codex' ? parse(stringify(entry(state))) : jsonEntry(id, command, args)
}

function inspect(paths: Target) {
  const { id, config, skill, stateFile, alternate } = paths
  const raw = read(stateFile)
  const original = read(config)
  const text = original ?? ''
  const json = id === 'codex' ? undefined : jsonConfig(id, original)
  const parsed = json ? undefined : toml(text)
  const existing = json ? json.existing : parsed?.mcp_servers?.dsh_agent
  const state = raw === undefined ? undefined : schema.parse(JSON.parse(raw))
  const segment = state ? block(state) : ''
  const mcp = !state ? existing === undefined ? 'missing' : 'conflict'
    : (state.config ?? config) === config && (json || text.includes(segment)) &&
      isDeepStrictEqual(json && existing ? JSON.parse(JSON.stringify(existing)) : existing, definition(id, state)) ? 'ready' : 'conflict'
  const skillStatus = !state ? stat(skill) || (alternate && stat(alternate)) ? 'conflict' : 'missing'
    : state.skill === skill && stat(skill)?.isDirectory() && digest(skill) === state.digest ? 'ready' : 'conflict'
  function render(next?: State) {
    if (json) return json.render(next && definition(id, next))
    const base = state ? text.replace(segment, '') : text
    if (state && parsed?.mcp_servers) {
      delete parsed.mcp_servers.dsh_agent
      const remaining = toml(base)
      if (!Object.keys(parsed.mcp_servers).length && !remaining.mcp_servers) delete parsed.mcp_servers
      if (!isDeepStrictEqual(parsed, remaining)) throw new Diagnostic('移除配置会影响其他条目，已停止')
    }
    const result = next ? base + block(next) : base
    if (next && !isDeepStrictEqual(toml(result).mcp_servers?.dsh_agent, definition(id, next))) throw new Diagnostic('无法安全添加 MCP 配置')
    return result
  }
  return { original, state, mcp, skillStatus, render }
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
    try {
      const { state, mcp, skillStatus } = inspect(target(id))
      const stale = !!state && !!installationIssue(state)
      return { id, mcp, skill: skillStatus, stale }
    } catch (e) {
      return { id, mcp: 'conflict', skill: 'unknown', error: e instanceof Diagnostic ? e.message : '无法读取客户端配置' }
    }
  })
}

export function installed(id: ClientId) {
  const { state } = checked(target(id))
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

export function manage(action: 'setup' | 'update' | 'uninstall', id: ClientId, port?: string) {
  const paths = target(id)
  const { managed, config, skill, stateFile } = paths
  mkdirSync(managed, { recursive: true, mode: 0o700 })
  if (!stat(managed)?.isDirectory()) throw new Diagnostic('安装记录目录异常')
  const lock = join(managed, 'install.lock')
  try { mkdirSync(lock) } catch { throw new Diagnostic('安装目录已锁定，请检查其他安装进程和 install.lock') }
  try {
    const { original, render, state } = checked(paths)
    if (!state && action === 'uninstall') return '尚未安装'
    if (!state && action === 'update') throw new Diagnostic('请先执行 setup ' + id)
    const next: State | undefined = action === 'uninstall' ? undefined : {
      format: 1, node: runtime(), cli, skill, config, digest: digest(source), port: port ?? state?.port
    }
    if (state && next && isDeepStrictEqual(state, schema.parse(JSON.parse(JSON.stringify(next))))) return '已安装，无需更改'
    const result = render(next)
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 })
    const backup = mkdtempSync(join(managed, 'backup-'))
    if (original !== undefined) writeFileSync(join(backup, basename(config)), original, { mode: 0o600 })
    if (state) {
      cpSync(stateFile, join(backup, 'install.json'))
      cpSync(skill, join(backup, 'dsh-delegate'), { recursive: true })
    }
    mkdirSync(dirname(skill), { recursive: true })
    const stage = mkdtempSync(join(dirname(skill), '.dsh-install-'))
    const old = join(stage, 'old')
    const fresh = join(stage, 'new')
    let configChanged = false, skillChanged = false, retainStage = false
    try {
      if (next) {
        cpSync(source, fresh, { recursive: true })
        if (digest(fresh) !== next.digest || !read(join(fresh, 'SKILL.md'))) throw new Diagnostic('Skill 复制验证失败')
      }
      if (read(config) !== original || (state ? digest(skill) !== state.digest : stat(skill))) throw new Diagnostic('安装期间文件发生变化')
      if (state) renameSync(skill, old)
      if (next) { renameSync(fresh, skill); skillChanged = true }
      atomic(config, result)
      configChanged = true
      if (next) atomic(stateFile, JSON.stringify(next))
      else rmSync(stateFile)
    } catch (error) {
      try {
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
    return (next ? '已配置 dsh_agent 和 dsh-delegate，请重启 ' + id : '已卸载 ' + id + ' 集成') + '。备份 ' + backup
  } finally { rmSync(lock, { recursive: true, force: true }) }
}
