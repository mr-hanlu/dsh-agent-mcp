import { createHash } from 'node:crypto'
import { Diagnostic } from './connection.js'

// Keep the decision in the skill. Loading it alone must never launch a task.
export const guidance = [
  'Before substantial multi-file work, independent review, or research with separable tasks,',
  'load the dsh-delegate skill to evaluate delegation if dsh_agent is available.',
  'Include follow-ups that start planned work. Skip small tasks, discussion, and delegated sessions.',
  'For DSH mode changes, use dsh-delegate even on a short request. Keep proactive, balanced or manual',
  'overrides in this chat only. Start each new chat with the DSH default from dsh_policy.',
  'Respect user instructions and permissions. Never delegate recursively.',
  'If the skill or policy is unavailable, do not automatically dispatch tasks.'
].join('\n')

const begin = '<!-- dsh-agent-mcp:begin '
const end = '<!-- dsh-agent-mcp:end -->'
const hash = (value: string) => createHash('sha256').update(value.replaceAll('\r\n', '\n')).digest('hex')

export function planGuidance(path: string, original: string | undefined, enabled: boolean, digest?: string) {
  const text = original ?? ''
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const fail = () => new Diagnostic('委派引导已修改或标记不完整，请备份并核对 dsh-agent-mcp 区块后重试：' + path)
  if (text.includes('\0') || text.includes('\ufffd')) throw fail()
  const block = (kind: string) => [begin + kind + ' -->', guidance, end, ''].join('\n').replaceAll('\n', nl)
  const start = text.indexOf(begin)
  const markers = text.match(/<!-- dsh-agent-mcp:(?:begin|end)/g)
  if (!markers) {
    if (!enabled) return { result: original }
    const kind = original === undefined ? 'created' : text && !text.endsWith('\n') ? 'joined' : 'existing'
    const addition = block(kind)
    return { result: text + (kind === 'joined' ? nl : '') + addition, digest: hash(addition) }
  }
  const match = /^<!-- dsh-agent-mcp:begin (created|joined|existing) -->\r?\n[\s\S]*?<!-- dsh-agent-mcp:end -->(?:\r?\n|$)/.exec(text.slice(start))
  if (!match || markers.length !== 2 || (start && text[start - 1] !== '\n')) throw fail()
  const [previous, kind] = match
  const current = block(kind)
  if (hash(previous.endsWith('\n') ? previous : previous + nl) !== (digest ?? hash(current))) throw fail()
  const before = text.slice(0, start)
  const after = text.slice(start + previous.length)
  if (enabled) return { result: before + current + after, digest: hash(current) }
  // Remove the separator only if it still terminates the original file.
  const rest = kind === 'joined' && !after ? before.replace(/\r?\n$/, '') : before + after
  return { result: kind === 'created' && !rest ? undefined : rest }
}
