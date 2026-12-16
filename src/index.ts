import schema from '@deepseek-ai/schemastery'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listen } from './mcp.js'
import { Sessions, type Host } from './sessions.js'

export const name = 'dsh-agent-mcp'
export const inject = ['llm', 'sessionController']
export const Config = schema.object({
  port: schema.number().min(1024).max(65535).step(1).default(47821).volatile(),
  roots: schema.array(schema.string()).default([]).volatile().description('可选的起始目录限制。留空时由主 Agent 指定。'),
  defaultProvider: schema.string().default('').volatile(),
  defaultModel: schema.string().default('').volatile(),
  allowOverride: schema.boolean().default(true).volatile(),
  limit: schema.number().min(1).max(32).step(1).default(4).volatile().description('同时执行的委派任务数量。')
})

export async function loadToken(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'token')
  try {
    await writeFile(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  const token = (await readFile(file, 'utf8')).trim()
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid DSH Agent MCP token file')
  return token
}

export async function apply(ctx: Host & {
  effect(fn: () => () => void | Promise<void>): unknown
  on(event: 'loader/volatile-update', listener: () => void): unknown
  logger: { error(error: unknown): void }
}, config: ReturnType<typeof Config>) {
  const tasks = new Sessions(ctx, () => ({
    roots: config.roots.get(), limit: config.limit.get(),
    defaultProvider: config.defaultProvider.get(), defaultModel: config.defaultModel.get(),
    allowOverride: config.allowOverride.get()
  }))
  async function open(port: number) {
    const token = await loadToken(join(homedir(), '.dsh', name, String(port)))
    return listen(tasks, token, port)
  }
  let port = config.port.get()
  let http = await open(port)
  let pending = Promise.resolve()
  let disposed = false
  ctx.on('loader/volatile-update', () => {
    pending = pending.then(async () => {
      const next = config.port.get()
      if (disposed || next === port) return
      // Bind first so an occupied port cannot take down the existing endpoint.
      const replacement = await open(next)
      http.close()
      http.closeAllConnections()
      http = replacement
      port = next
    }).catch(error => ctx.logger.error(error))
  })
  ctx.effect(() => async () => {
    disposed = true
    await pending
    http.close()
    http.closeAllConnections()
  })
}
