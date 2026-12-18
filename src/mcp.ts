import { answersSchema } from './questions.js'
import { name as pluginName, proof, version } from './connection.js'
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, parse } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Sessions } from './sessions.js'

const taskId = z.string().uuid()
const name = z.string().trim().min(1).max(256)

type Scope = { root: string } | { error: string }
const invalidScope = { error: 'Invalid project scope' }

async function resolveScope(header: string | string[] | undefined): Promise<Scope> {
  if (header === undefined) return { error: 'Project scope required' }
  if (typeof header !== 'string') return invalidScope
  let path: string
  try {
    path = decodeURIComponent(header)
  } catch {
    return invalidScope
  }
  if (!path || !isAbsolute(path)) return invalidScope
  let root: string
  try {
    root = await realpath(path)
    if (!(await stat(root)).isDirectory()) return invalidScope
  } catch {
    return invalidScope
  }
  if (root === parse(root).root) return invalidScope
  let home: string
  try {
    home = await realpath(homedir())
  } catch {
    home = homedir()
  }
  if (root === home) return invalidScope
  return { root }
}

async function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(await value) }] }
}

function tools(tasks: Sessions, scope: Scope) {
  const project = () => {
    if ('root' in scope) return scope.root
    throw new Error(scope.error)
  }
  const server = new McpServer({ name: pluginName, version })
  server.registerTool('dsh_models', { description: 'List DSH providers and models, including each model’s available reasoning efforts and default effort when DSH exposes them.' },
    () => result(tasks.models()))
  server.registerTool('dsh_spawn', {
    description: 'Delegate an explicitly requested or otherwise suitable DSH task. Respect project data-sharing rules. Omit selection unless the user names a model. Use dsh_models to see each model’s available reasoning efforts. With a selection, reasoningEffort is optional: omit it to use that model’s default, or pass one of the efforts listed for that model. The configured plugin default reasoning effort applies only to the plugin default model when selection is omitted. Wait with taskId.',
    inputSchema: {
      cwd: z.string().min(1).describe('Authorized absolute working directory on the DSH host. This is not a sandbox.'),
      task: z.string().trim().min(1).max(64000).describe('Specify objective, allowed reads and sources, writes and commands (default none), stop conditions, no further delegation, concise deliverables and verification. For authorized persistent output specify exact path, format and overwrite policy.'),
      selection: z.object({ provider: name, model: name, reasoningEffort: name.optional() }).optional(),
      title: name.optional().describe('Optional delegation title for history. Defaults to 未命名委派; the prompt is never used as the title.')
    }
  }, ({ cwd, task, selection, title }, { signal }) => result(tasks.spawn(cwd, task, selection, signal, project(), title)))
  server.registerTool('dsh_send', {
    description: 'Append a new task to an existing delegation session in the current project. Only allowed after the previous round ended exclusively and the session is idle; never creates a session or changes its model, and also works after its handle was closed.',
    inputSchema: {
      sessionId: z.string().min(1).describe('DSH sessionId of an existing delegation in this project.'),
      task: z.string().trim().min(1).max(64000).describe('Objective for the new round: allowed reads and sources, writes and commands (default none), stop conditions, no further delegation, concise deliverables and verification.')
    }
  }, ({ sessionId, task }, { signal }) => result(tasks.send(sessionId, task, signal, project())))
  server.registerTool('dsh_list', { description: 'List open delegation handles for the current project.' },
    () => result(tasks.list(project())))
  server.registerTool('dsh_sessions', {
    description: 'List this project’s delegation history, newest first, including closed delegations. Conversation content is never included.',
    inputSchema: { query: z.string().optional().describe('Optional case-insensitive title filter.') }
  }, ({ query }) => result(tasks.history(query, project())))
  server.registerTool('dsh_session_get', {
    description: 'Get one delegation history record in this project by its DSH sessionId.',
    inputSchema: { sessionId: z.string().min(1) }
  }, ({ sessionId }) => result(tasks.session(sessionId, project())))
  server.registerTool('dsh_respond', {
    description: 'Respond only to a live ordinary question returned by dsh_wait. Supply one answer per question with selected option labels (empty array for custom text). Set handoff=true instead for decisions requiring the human. Never approve permissions. Wait again on the same taskId after answering.',
    inputSchema: { taskId, requestId: z.string().uuid(), answers: answersSchema.optional(), handoff: z.boolean().optional() }
  }, ({ taskId, requestId, answers, handoff }, { signal }) => {
    if (Boolean(answers) === Boolean(handoff)) throw new Error('Supply either answers or handoff=true')
    return result(tasks.respond(taskId, requestId, answers, signal, project()))
  })
  server.registerTool('dsh_wait', {
    description: 'Wait for a turn. Retry on timeout. For input-required with kind question use dsh_respond within the authorized scope. All other input requires the human in DSH Desktop.',
    inputSchema: { taskId, timeoutMs: z.number().int().min(100).max(55000).default(20000) }
  }, ({ taskId, timeoutMs }, { signal }) => result(tasks.wait(taskId, timeoutMs, signal, project())))
  server.registerTool('dsh_cancel', {
    description: 'Request cancellation of the current turn. Queued messages may still run.',
    inputSchema: { taskId }
  }, ({ taskId }) => result(tasks.cancel(taskId, project())))
  server.registerTool('dsh_close', {
    description: 'Release an idle delegation handle. Retains DSH history.',
    inputSchema: { taskId }
  }, ({ taskId }, { signal }) => result(tasks.close(taskId, signal, project())))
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
    const server = tools(tasks, await resolveScope(req.headers['x-dsh-project']))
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
