import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, accessSync, constants, realpathSync, statSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { clients, target, jsonConfig, jsonEntry, type Target, type ClientId } from './targets.js'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { codexConfig } from './codex-config.js'
import { planGuidance } from './guidance.js'
import { z } from 'zod'
import { Diagnostic, validPort } from './connection.js'

const source = fileURLToPath(new URL('../skills/dsh-delegate/', import.meta.url))
const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
const schema = z.object({
  origin: z.object({
    created: z.boolean(), blank: z.string().regex(/^\s*$/).optional(), container: z.string().optional()
  }).optional(),
  guidance: z.object({ path: z.string(), digest: z.string() }).optional(),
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
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Diagnostic('文件不是有效的 UTF-8，未修改：' + path)
  return text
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

function instructions(paths: Target, state: State | undefined, enabled: boolean) {
  // Only operate on known client paths, never an arbitrary path from the manifest.
  const saved = state?.guidance
  if (saved && saved.path !== paths.instructions && saved.path !== paths.override)
    throw new Diagnostic('引导路径已变化，请恢复原配置目录后解除接入')
  const files = []
  let record: State['guidance']
  // Re-evaluate precedence from the user's own rules, never from our block.
  let active = paths.instructions
  const override = paths.override && read(paths.override)
  if (paths.override) {
    const user = planGuidance(paths.override, override, false, saved?.path === paths.override ? saved.digest : undefined)
    if (user.result?.trim()) active = paths.override
  }
  for (const path of [paths.instructions, paths.override]) {
    if (!path || (paths.fallback && !stat(path))) continue
    const original = path === paths.override ? override : read(path)
    const { result, digest } = planGuidance(path, original, enabled && path === active,
      saved?.path === path ? saved.digest : undefined)
    if (digest) record = { path, digest }
    if (result !== original) files.push({ path, original, result })
  }
  return { files, record, changed: files.length > 0 }
}

function inspect(paths: Target) {
  const { id, config, skill, stateFile, alternate } = paths
  const raw = read(stateFile)
  const original = read(config)
  const bom = original?.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = original?.slice(bom.length)
  const file = id === 'codex' ? codexConfig(body ?? '') : jsonConfig(id, body)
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
    if (!next) {
      if (original === undefined) return
      const rest = file.render(undefined, state?.origin?.container)
      const empty = id === 'codex' ? rest === '' : rest === '{}'
      if (empty && !bom && state?.origin?.created) return
      if (empty && state?.origin?.blank !== undefined) return bom + state.origin.blank
      return bom + rest
    }
    next.origin = state?.origin ?? {
      created: original === undefined,
      blank: !body?.trim() ? body : undefined,
      container: 'container' in file ? file.container : undefined
    }
    if (state && matches && mcp !== 'conflict' && enabled === !off && isDeepStrictEqual(expected, registration(id, next))) {
      if (saved) next.parked = saved
      return original
    }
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
      return bom + file.render(enabled ? value : undefined)
    }
    const flag = negative ? 'disabled' : 'enabled'
    if (!enabled || 'enabled' in value || 'disabled' in value) {
      delete value[negative ? 'enabled' : 'disabled']
      value[flag] = negative ? !enabled : enabled
    }
    return bom + file.render(value)
  }
  // Missing managed components need no repair before disconnecting. Never
  // treat a redirected entry or a modified skill as merely absent.
  const removable = !!state && (state.config ?? config) === config && state.skill === skill &&
    (mcp !== 'conflict' || existing === undefined) && (!info || skillStatus === 'ready')
  return { original, state, off, mcp, removable, skillStatus, render, fingerprint, raw, error }
}
function checked(paths: Target, uninstall = false) {
  const view = inspect(paths)
  if (uninstall && view.removable) return view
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
      const { state, mcp, removable, skillStatus, error } = inspect(paths)
      const plan = instructions(paths, state, mcp === 'ready')
      const stale = !!state && (!!installationIssue(state) || !!plan.changed)
      const guidance = mcp !== 'ready' ? mcp : plan.changed ? 'missing' : plan.record ? 'ready' : 'mcp'
      return { id, mcp, skill: skillStatus, guidance, removable, stale, error }
    } catch (e) {
      return { id, mcp: 'invalid', skill: 'unknown', error: [e instanceof Diagnostic ? e.message : '无法读取客户端配置', config].filter(Boolean).join(' · ') }
    }
  })
}

export function installed(id: ClientId) {
  const paths = target(id)
  const { state, mcp } = checked(paths)
  if (mcp === 'disabled') throw new Diagnostic('MCP 已禁用，请先启用')
  const issue = state && (installationIssue(state) || (instructions(paths, state, true).changed && '委派引导需要更新'))
  if (issue) throw new Diagnostic(issue + '，请执行 update ' + id)
  return state
}

type Change = { path: string, original?: string, result?: string, mode?: number }

// Stage beside the target. Check the live file after staging, including on rollback.
function replaceFile({ path, original, result, mode }: Change) {
  const tmp = path + '.' + randomUUID()
  try {
    if (result !== undefined) {
      writeFileSync(tmp, result, { flag: 'wx', mode: 0o600 })
      if (mode !== undefined) chmodSync(tmp, mode)
    }
    if (read(path) !== original || (original !== undefined && mode !== undefined && (lstatSync(path).mode & 0o777) !== mode))
      throw new Diagnostic('安装期间文件发生变化，已停止：' + path)
    if (result === undefined) rmSync(path)
    else renameSync(tmp, path)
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
    const { original, render, state, raw, fingerprint, off } = action === 'repair' ? inspect(paths) : checked(paths, action === 'uninstall')
    const toggle = action === 'enable' || action === 'disable'
    if (!state && toggle) throw new Diagnostic('请先接入客户端')
    if (!state && action === 'uninstall') return '尚未安装'
    if (!state && action === 'update') throw new Diagnostic('请先执行 setup ' + id)
    const next: State | undefined = action === 'uninstall' ? undefined : toggle && state ? { ...state } : {
      format: 1, node: runtime(), cli, skill, config, digest: digest(source), port: port ?? state?.port
    }
    const enabled = toggle ? action === 'enable' : !off
    const result = render(next, toggle ? enabled : undefined)
    const rule = instructions(paths, state, !!next && enabled)
    if (next) {
      if (rule.record) next.guidance = rule.record
      else delete next.guidance
    }
    if (!toggle && action !== 'repair' && state && next && !rule.changed &&
        isDeepStrictEqual(state, schema.parse(JSON.parse(JSON.stringify(next))))) return '已安装，无需更改'
    const changeSkill = !toggle && (!next || fingerprint !== next.digest)
    const changes: Change[] = [...rule.files]
    if (result !== original) changes.unshift({ path: config, original, result })
    const backup = mkdtempSync(join(managed, 'backup-'))
    if (original !== undefined) writeFileSync(join(backup, basename(config)), original, { mode: 0o600 })
    for (const change of changes) {
      mkdirSync(dirname(change.path), { recursive: true, mode: 0o700 })
      if (change.original === undefined) continue
      const info = lstatSync(change.path)
      if (info.nlink > 1) throw new Diagnostic('配置文件有多个硬链接，未修改：' + change.path)
      change.mode = info.mode & 0o777
      if (change.path !== config) {
        const name = change.path === paths.override ? 'guidance.override.md' : 'guidance.md'
        writeFileSync(join(backup, name), change.original, { mode: 0o600 })
      }
    }
    if (raw !== undefined) cpSync(stateFile, join(backup, 'install.json'))
    if (changeSkill && fingerprint) cpSync(skill, join(backup, 'dsh-delegate'), { recursive: true })
    mkdirSync(dirname(skill), { recursive: true })
    const stage = mkdtempSync(join(dirname(skill), '.dsh-install-'))
    const old = join(stage, 'old')
    const fresh = join(stage, 'new')
    const applied: Change[] = []
    let skillChanged = false, retainStage = false
    try {
      if (next && changeSkill) {
        cpSync(source, fresh, { recursive: true })
        if (digest(fresh) !== next.digest || !read(join(fresh, 'SKILL.md'))) throw new Diagnostic('Skill 复制验证失败')
      }
      if (read(config) !== original || read(stateFile) !== raw || (stat(skill) && digest(skill)) !== fingerprint) throw new Diagnostic('安装期间文件发生变化')
      if (changeSkill && fingerprint) renameSync(skill, old)
      if (next && changeSkill) { renameSync(fresh, skill); skillChanged = true }
      for (const change of changes) {
        replaceFile(change)
        applied.push(change)
      }
      replaceFile({ path: stateFile, original: raw, result: next && JSON.stringify(next) })
    } catch (error) {
      // A concurrent edit to one file must not prevent restoring the other files.
      for (const change of applied.reverse()) {
        try { replaceFile({ ...change, original: change.result, result: change.original }) }
        catch { retainStage = true }
      }
      try {
        if (skillChanged) {
          if (digest(skill) !== next?.digest) throw new Diagnostic('Skill 已被其他程序修改')
          renameSync(skill, fresh)
        }
        if (stat(old)) renameSync(old, skill)
      } catch { retainStage = true }
      if (retainStage) throw new Diagnostic('回滚异常，请检查备份 ' + backup + ' 和暂存目录 ' + stage)
      throw error instanceof Diagnostic ? error : new Diagnostic('安装操作失败，已回滚。备份 ' + backup)
    } finally {
      if (!retainStage) {
        rmSync(stage, { recursive: true, force: true })
      }
    }
    if (toggle) return (action === 'enable' ? '已启用 ' : '已禁用 ') + id
    return (next ? '已配置 dsh_agent、dsh-delegate 和委派引导，请重启 ' + id : '已卸载 ' + id + ' 集成') + '。备份 ' + backup
  } finally { rmSync(lock, { recursive: true, force: true }) }
}
