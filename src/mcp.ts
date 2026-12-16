import { name as pluginName, proof, version } from './connection.js'
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Sessions } from './sessions.js'

const taskId = z.string().uuid()
const name = z.string().trim().min(1).max(256)

async function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(await value) }] }
}

function tools(tasks: Sessions) {
  const server = new McpServer({ name: pluginName, version })
  server.registerTool('dsh_models', { description: 'List DSH providers and models.' },
    () => result(tasks.models()))
  server.registerTool('dsh_spawn', {
    description: 'Delegate an explicitly requested DSH task, or only high-volume research, exploration, synthesis or repetitive work requiring little judgment and independently verifiable results. Respect project data-sharing rules. Omit selection unless the user names a model. Wait with taskId.',
    inputSchema: {
      cwd: z.string().min(1).describe('Authorized absolute working directory on the DSH host. This is not a sandbox.'),
      task: z.string().trim().min(1).max(64000).describe('Specify objective, allowed reads and sources, writes and commands (default none), stop conditions, no further delegation, concise deliverables and verification. For authorized persistent output specify exact path, format and overwrite policy.'),
      selection: z.object({ provider: name, model: name, reasoningEffort: name.optional() }).optional()
    }
  }, ({ cwd, task, selection }, { signal }) => result(tasks.spawn(cwd, task, selection, signal)))
  server.registerTool('dsh_list', { description: 'List delegation handles retained by this plugin instance.' },
    () => result(tasks.list()))
  server.registerTool('dsh_wait', {
    description: 'Wait for a turn. Retry on timeout. Resolve input-required in DSH Desktop.',
    inputSchema: { taskId, timeoutMs: z.number().int().min(100).max(55000).default(20000) }
  }, ({ taskId, timeoutMs }, { signal }) => result(tasks.wait(taskId, timeoutMs, signal)))
  server.registerTool('dsh_cancel', {
    description: 'Request cancellation of the current turn. Queued messages may still run.',
    inputSchema: { taskId }
  }, ({ taskId }) => result(tasks.cancel(taskId)))
  server.registerTool('dsh_close', {
    description: 'Release an idle delegation handle. Retains DSH history.',
    inputSchema: { taskId }
  }, ({ taskId }, { signal }) => result(tasks.close(taskId, signal)))
  return server
}

export async function listen(tasks: Sessions, token: string, port: number, instance?: string) {
  const credentials = [token]
  if (instance) credentials.push(proof(token, instance, 'proxy'))
  const expected = credentials.map(value => Buffer.from('Bearer ' + value))
  const http = createServer(async (req, res) => {
    const address = http.address()
    if (!address || typeof address === 'string' || req.headers.host !== '127.0.0.1:' + address.port || req.headers.origin !== undefined) {
      res.writeHead(403).end()
      return
    }
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (!expected.some(value => auth.length === value.length && timingSafeEqual(auth, value))) {
      const challenge = req.headers['x-dsh-challenge']
      if (instance && req.method === 'GET' && req.url === '/health' &&
          typeof challenge === 'string' && /^[a-f0-9-]{36}$/.test(challenge)) {
        res.setHeader('x-dsh-instance', instance)
        res.setHeader('x-dsh-proof', proof(token, instance, challenge))
      }
      res.writeHead(401).end()
      return
    }
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200).end('ok')
      return
    }
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    // Stateless HTTP: sessions live at the plugin level, never on the transport.
    const server = tools(tasks)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.once('close', () => { void server.close().catch(() => {}) })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  http.listen(port, '127.0.0.1')
  await once(http, 'listening')
  return http
}
