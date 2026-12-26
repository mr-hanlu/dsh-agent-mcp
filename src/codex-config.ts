import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'
import { Diagnostic } from './connection.js'

function toml(text: string) {
  try { return parse(text) as { mcp_servers?: Record<string, unknown> } }
  catch { throw new Diagnostic('无法解析 config.toml，请检查 TOML 语法和同名配置') }
}

const begin = '# BEGIN dsh-agent-mcp'
const end = '# END dsh-agent-mcp'

// Locate tables, including nested tool policies. Treat matches as candidates
// only: reparse and compare the entire remaining document before any write.
function removeTables(text: string) {
  const headers = [...text.matchAll(/^[ \t]*\[\[?[^\r\n]+?\]\]?[ \t]*(?:#[^\r\n]*)?\r?$/gm)]
  const owned = /^\s*\[\[?\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:dsh_agent|"dsh_agent"|'dsh_agent')\s*[.\]]/
  for (let i = headers.length - 1; i >= 0; i--) {
    const header = headers[i]
    if (!owned.test(header[0])) continue
    const nextOwned = headers[i + 1] && owned.test(headers[i + 1][0])
    let start = header.index!
    let stop = headers[i + 1]?.index ?? text.length
    const prefix = text.slice(0, start).match(/(?:\r?\n)?# BEGIN dsh-agent-mcp\r?\n$/)
    if (prefix) start -= prefix[0].length
    const lines = text.slice(start, stop).split(/(?<=\n)/)
    while (!nextOwned && lines.length) {
      const line = lines.pop()!
      if (line.trim() === end) break
      if (line.trim() && !line.trim().startsWith('#')) break
      stop -= line.length
    }
    const before = text.slice(0, start)
    const after = text.slice(stop)
    // New user sections can follow our block even if the original file had no final newline.
    const separator = before && after && !before.endsWith('\n') && !/^\r?\n/.test(after)
      ? text.includes('\r\n') ? '\r\n' : '\n' : ''
    text = before + separator + after
  }
  return text
}

export function codexConfig(text: string) {
  const parsed = toml(text)
  const existing = parsed.mcp_servers?.dsh_agent
  function render(value?: Record<string, unknown>) {
    const base = existing === undefined ? text : removeTables(text)
    const remaining = toml(base)
    if (parsed.mcp_servers && existing !== undefined) {
      delete parsed.mcp_servers.dsh_agent
      if (!Object.keys(parsed.mcp_servers).length && !remaining.mcp_servers) delete parsed.mcp_servers
    }
    const unsafe = new Diagnostic('无法单独修改 [mcp_servers.dsh_agent]，请检查该配置段')
    if (!isDeepStrictEqual(parsed, remaining)) throw unsafe
    if (!value) return base
    const nl = base.includes('\r\n') ? '\r\n' : '\n'
    const block = stringify({ mcp_servers: { dsh_agent: value } }).trimEnd().replaceAll('\n', nl)
    const result = [base, begin, block, end, ''].join(nl)
    const expected = toml(base)
    expected.mcp_servers ??= Object.create(null) as Record<string, unknown>
    expected.mcp_servers.dsh_agent = Object.assign(Object.create(null), value)
    if (!isDeepStrictEqual(toml(result), expected)) throw unsafe
    return result
  }
  return { existing, render }
}
