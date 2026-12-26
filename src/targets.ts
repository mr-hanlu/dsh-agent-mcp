import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createScanner, SyntaxKind, findNodeAtLocation, applyEdits, modify, parseTree, getNodeValue, type Node, type ParseError } from 'jsonc-parser'
import { isDeepStrictEqual } from 'node:util'
import { Diagnostic } from './connection.js'

export const clients = ['claude', 'codex', 'cursor', 'opencode', 'antigravity'] as const
export type ClientId = typeof clients[number]
export function clientId(value: unknown): ClientId {
  const id = value === 'claude-code' ? 'claude' : value
  if (!clients.some(key => key === id)) throw new Diagnostic('支持的客户端 ' + clients.join(', '))
  return id as ClientId
}

export function target(id: ClientId) {
  const home = homedir()
  const codex = resolve(process.env.CODEX_HOME || join(home, '.codex'))
  const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'))
  const cursor = join(home, '.cursor')
  const open = resolve(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')
  const gemini = join(home, '.gemini')
  const legacy = join(gemini, 'antigravity')
  const google = join(gemini, 'config')
  const paths = {
    codex: [join(codex, 'config.toml'), join(home, '.agents')],
    claude: [process.env.CLAUDE_CONFIG_DIR ? join(claude, '.claude.json') : join(home, '.claude.json'), claude],
    cursor: [join(cursor, 'mcp.json'), cursor],
    opencode: [join(open, existsSync(join(open, 'opencode.jsonc')) ? 'opencode.jsonc' : 'opencode.json'), open],
    antigravity: [join(google, 'mcp_config.json'), google]
  }
  if (id === 'opencode' && (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_DIR ||
      (existsSync(join(open, 'opencode.jsonc')) && existsSync(join(open, 'opencode.json'))))) {
    throw new Diagnostic('OpenCode 存在多个或自定义配置，请先核对生效的全局配置')
  }
  if (id === 'antigravity' && existsSync(join(legacy, 'mcp_config.json')) && !existsSync(paths.antigravity[0])) {
    paths.antigravity = [join(legacy, 'mcp_config.json'), legacy]
  }
  const [config, dir] = paths[id]
  const instructions = {
    codex: join(codex, 'AGENTS.md'),
    claude: join(claude, 'rules', 'dsh-delegate.md'),
    opencode: join(open, 'AGENTS.md'),
    antigravity: join(google, 'AGENTS.md'),
    cursor: undefined
  }[id]
  const override = id === 'codex' ? join(codex, 'AGENTS.override.md') : undefined
  // Creating AGENTS.md would suppress OpenCode's fallback to Claude's global rules.
  const fallback = id === 'opencode' && existsSync(join(home, '.claude', 'CLAUDE.md'))
  const managed = id === 'codex' ? join(codex, 'dsh-agent-mcp') : join(home, '.dsh', 'dsh-agent-mcp', 'clients', id)
  return { id, config, managed, instructions, override, fallback, stateFile: join(managed, 'install.json'), skill: join(dir, 'skills', 'dsh-delegate'),
    alternate: id === 'codex' ? join(codex, 'skills', 'dsh-delegate') : undefined }
}
export type Target = ReturnType<typeof target>

export function jsonEntry(id: ClientId, node: string, args: string[]) {
  if (id === 'opencode') return { type: 'local', command: [node, ...args] }
  if (id === 'claude') return { type: 'stdio', command: node, args }
  return { command: node, args }
}

function decode(text: string, comments: boolean) {
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: comments, disallowComments: !comments })
  if (!tree || errors.length || tree.type !== 'object') throw new Diagnostic('客户端 JSON 配置无效，未修改')
  function check(node: Node) {
    if (node.type === 'object') {
      const keys = node.children?.map(item => item.children?.[0].value) ?? []
      if (new Set(keys).size !== keys.length) throw new Diagnostic('客户端配置存在重复键，未修改')
    }
    node.children?.forEach(check)
  }
  check(tree)
  return getNodeValue(tree)
}

export function jsonConfig(id: ClientId, original: string | undefined) {
  const text = original?.trim() ? original : '{}'
  const comments = id === 'opencode' || id === 'cursor'
  const data = decode(text, comments)
  // V2 reads V1 entries too. Only use the nested shape for existing V2 files.
  const nested = data.mcp?.servers !== undefined || data.mcp?.timeout !== undefined
  const path = id === 'opencode' ? nested ? ['mcp', 'servers'] : ['mcp'] : ['mcpServers']
  if (id === 'opencode' && nested && data.mcp?.dsh_agent !== undefined) {
    throw new Diagnostic('OpenCode 同时存在旧条目和新版配置，请先处理冲突')
  }
  const container = findNodeAtLocation(parseTree(text)!, path) ? undefined : path.join('.')
  let parent = data
  for (const key of path) {
    if (parent[key] === undefined) parent[key] = Object.create(null)
    parent = parent[key]
    if (!parent || typeof parent !== 'object' || Array.isArray(parent)) throw new Diagnostic('MCP 配置格式异常')
  }
  return {
    nested, container,
    existing: parent.dsh_agent,

    render(value: unknown, ownedContainer?: string) {
      const location = [...path, 'dsh_agent']
      let result = text
      if (value !== undefined) {
        result = applyEdits(text, modify(text, location, value, {}))
        parent.dsh_agent = value
      } else {
        if (parent.dsh_agent !== undefined) {
          result = applyEdits(text, removeProperty(text, location))
          delete parent.dsh_agent
        } else if (container) return original ?? ''
        // A user may have added comments or siblings since connection.
        if (ownedContainer === path.join('.') && !Object.keys(parent).length) {
          const property = findNodeAtLocation(parseTree(result)!, path)!.parent!
          const fragment = result.slice(property.offset, property.offset + property.length)
          if (!fragment.includes('//') && !fragment.includes('/*')) {
            result = applyEdits(result, removeProperty(result, path))
            const owner = path.length === 1 ? data : data[path[0]]
            delete owner[path.at(-1)!]
          }
        }
      }
      if (!isDeepStrictEqual(decode(result, comments), decode(JSON.stringify(data), comments))) {
        throw new Diagnostic('修改会影响其他配置，已停止')
      }
      return result
    }
  }
}

// jsonc-parser's default deletion also consumes nearby comments. Remove
// only this property and one adjacent comma, leaving sibling text intact.
function removeProperty(text: string, path: string[]) {
  const property = findNodeAtLocation(parseTree(text)!, path)!.parent!
  const siblings = property.parent!.children!
  const index = siblings.indexOf(property)
  const edits = [{ offset: property.offset, length: property.length, content: '' }]
  const scanner = createScanner(text, true)
  scanner.setPosition(property.offset + property.length)
  // The installer appends its property after the preceding comma. Leave
  // any original trailing comma (including comments before it) in place.
  if ((index === 0 || index < siblings.length - 1) && scanner.scan() === SyntaxKind.CommaToken) {
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: '' })
  } else if (index > 0) {
    const previous = siblings[index - 1]
    scanner.setPosition(previous.offset + previous.length)
    if (scanner.scan() !== SyntaxKind.CommaToken) throw new Diagnostic('无法单独移除 dsh_agent')
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: '' })
  }
  return edits
}
