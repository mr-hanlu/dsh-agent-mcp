import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

export const DEFAULT_TITLE = '未命名委派'
export type Selection = { provider: string; model: string; reasoningEffort?: string }

const selectionSchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional()
})

export const clientSource = z.enum(['Codex', 'Claude Code', 'Cursor', 'OpenCode', 'Antigravity'])
export type ClientSource = z.infer<typeof clientSource>

// Display hint only. Never use a self-reported client name for authorization.
export function identifyClient(name: unknown): ClientSource | undefined {
  if (typeof name !== 'string') return
  switch (name.trim().toLowerCase()) {
    case 'codex': case 'codex-mcp-client': case 'codex_cli_rs': return 'Codex'
    case 'claude-code': case 'claude code': return 'Claude Code'
    case 'cursor': case 'cursor-vscode': return 'Cursor'
    case 'opencode': return 'OpenCode'
    case 'antigravity': return 'Antigravity'
  }
}

const taskSchema = z.strictObject({
  version: z.literal(1),
  taskId: z.string().uuid(),
  sessionId: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string().min(1).refine(isAbsolute),
  project: z.string().min(1).refine(isAbsolute),
  model: selectionSchema,
  createdAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
  status: z.string().min(1),
  closed: z.boolean(),
  report: z.literal(true).optional(),
  client: clientSource.optional(),
  reportedOutcome: z.enum(['done', 'partial', 'blocked']).optional(),
  offset: z.number().int().nonnegative()
})

export type StoredTask = z.infer<typeof taskSchema>
export type HistoryRecord = Pick<StoredTask,
  'sessionId' | 'taskId' | 'title' | 'cwd' | 'model' | 'createdAt' | 'status' | 'closed'>

export function publicRecord(task: StoredTask): HistoryRecord {
  return {
    sessionId: task.sessionId,
    taskId: task.taskId,
    title: task.title,
    cwd: task.cwd,
    model: { ...task.model },
    createdAt: task.createdAt,
    status: task.status,
    closed: task.closed
  }
}

const filename = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i
const maxSize = 256 * 1024

async function prepare(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory() ||
      (process.getuid && info.uid !== process.getuid())) throw new Error('Unsafe history directory')
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700)
}

export async function writeHistory(dir: string, task: StoredTask) {
  await prepare(dir)
  const target = join(dir, task.taskId + '.json')
  const temporary = join(dir, '.' + task.taskId + '.' + randomUUID() + '.tmp')
  try {
    await writeFile(temporary, JSON.stringify(task), { flag: 'wx', mode: 0o600 })
    await rename(temporary, target)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function removeHistory(dir: string, taskId: string) {
  try {
    await unlink(join(dir, taskId + '.json'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function readHistory(dir: string) {
  let entries
  try {
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory() ||
        (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Unsafe history directory')
    }
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
  const result: StoredTask[] = []
  for (const entry of entries) {
    if (!filename.test(entry.name) || entry.isSymbolicLink() || !entry.isFile()) continue
    const path = join(dir, entry.name)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxSize) continue
      if (process.getuid && info.uid !== process.getuid()) continue
      if (process.getuid && (info.mode & 0o077)) continue
      const parsed = taskSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
      if (parsed.success && parsed.data.taskId + '.json' === entry.name) result.push(parsed.data)
    } catch {}
  }
  return result
}
