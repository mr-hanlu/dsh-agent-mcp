import { registerRecursionGuard, type GuardContext } from './recursion.js'
import schema from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { directory, loadToken, name, publish } from './connection.js'
import { registerManagement, type ManagementContext } from './management.js'
import { listen } from './mcp.js'
import { Sessions, type Host, type QuestionRequest } from './sessions.js'

export { loadToken, name }
export const inject = ['llm', 'sessionController']
export const Config = schema.object({
  port: schema.number().min(1024).max(65535).step(1).default(47821).volatile(),
  defaultProvider: schema.string().default('').volatile(),
  defaultModel: schema.string().default('').volatile(),
  defaultReasoningEffort: schema.string().default('').volatile(),
  allowOverride: schema.boolean().default(true).volatile(),
  delegationStrategy: schema.union(['proactive', 'balanced', 'manual']).default('balanced').volatile(),
  limit: schema.number().min(1).max(32).step(1).default(4).volatile().description('同时执行的委派任务数量。')
})

export async function apply(ctx: Host & {
  inject?(keys: string[], setup: (ctx: ManagementContext & GuardContext) => void): unknown
  effect(fn: () => () => void | Promise<void>): unknown
  on(event: 'user-questions/request', listener: (request: QuestionRequest, next: () => Promise<unknown>) => Promise<unknown>,
    options: { global: true; prepend: true }): unknown
  on(event: 'loader/volatile-update', listener: () => void): unknown
  logger: { error(error: unknown): void }
}, config: ReturnType<typeof Config>) {
  const tasks = new Sessions(ctx, () => ({
    limit: config.limit.get(),
    defaultProvider: config.defaultProvider.get(), defaultModel: config.defaultModel.get(),
    defaultReasoningEffort: config.defaultReasoningEffort.get(),
    allowOverride: config.allowOverride.get(),
    delegationStrategy: config.delegationStrategy.get()
  }), join(directory(config.port.get()), 'history'))
  await tasks.restore()
  ctx.on('user-questions/request', (request, next) => tasks.onQuestion(request, next),
    { global: true, prepend: true })
  ctx.inject?.(['tools', 'agents'], layer => registerRecursionGuard(layer, tasks))
  ctx.inject?.(['typert'], layer => registerManagement(layer, tasks))
  async function open(port: number) {
    const token = await loadToken(directory(port))
    const instance = randomUUID()
    const server = await listen(tasks, token, port, instance)
    function stop() {
      server.close()
      server.closeAllConnections()
    }
    try {
      const remove = await publish(port, instance)
      return async () => {
        try { await remove() } catch (error) { ctx.logger.error(error) }
        finally { stop() }
      }
    } catch (error) {
      stop()
      throw error
    }
  }
  let port = config.port.get()
  let shutdown = await open(port)
  let pending = Promise.resolve()
  let disposed = false
  ctx.on('loader/volatile-update', () => {
    pending = pending.then(async () => {
      const next = config.port.get()
      if (disposed || next === port) return
      // Bind first so an occupied port cannot take down the existing endpoint.
      const replacement = await open(next)
      await shutdown()
      shutdown = replacement
      port = next
    }).catch(error => ctx.logger.error(error))
  })
  ctx.effect(() => async () => {
    disposed = true
    await pending
    await shutdown()
  })
}
