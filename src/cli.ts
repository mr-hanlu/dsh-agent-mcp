#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { JSONRPCMessageSchema, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js'
import { identifyClient, type ClientSource } from './history.js'
import { Diagnostic, discover, validPort } from './connection.js'

// The plugin uses stateless HTTP with JSON responses. Keep the caller's
// initialization, request IDs and tool schemas intact across the bridge.
async function abortable<T>(work: Promise<T>, signal: AbortSignal) {
  if (signal.aborted) { void work.catch(() => {}); throw signal.reason }
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, aborted]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

async function connect(endpoint: Awaited<ReturnType<typeof discover>>) {
  const transport = new StdioServerTransport()
  let client: ClientSource | undefined
  const pending = new Map<RequestId, AbortController>()
  const stopped = new AbortController()
  const port = String(endpoint.port)
  transport.onclose = () => stopped.abort()
  process.stdin.once('end', () => void transport.close())
  transport.onerror = () => console.error('STDIO 消息无效')

  // Only read-only requests with no side effects may be re-probed and replayed.
  // Writes, including dsh_send, must never be replayed automatically.
  function replayable(message: JSONRPCMessage) {
    if (!('method' in message)) return false
    if (message.method === 'tools/list') return true
    if (message.method !== 'tools/call') return false
    const name = (message.params as { name?: unknown } | undefined)?.name
    return name === 'dsh_policy' || name === 'dsh_list' || name === 'dsh_models' ||
      name === 'dsh_sessions' || name === 'dsh_session_get'
  }

  async function forward(message: JSONRPCMessage) {
    if (!('method' in message)) return
    if (message.method === 'notifications/cancelled') {
      const id = message.params?.requestId
      if (typeof id === 'string' || typeof id === 'number') pending.get(id)?.abort()
      return
    }
    const controller = new AbortController()
    const id = 'id' in message ? message.id : undefined
    if (id !== undefined) pending.set(id, controller)
    const timeout = AbortSignal.timeout(60000)
    const signal = AbortSignal.any([controller.signal, stopped.signal, timeout])
    const cancelled = () => controller.signal.aborted || stopped.signal.aborted
    const mayRetry = id !== undefined && replayable(message)
    const report = async (text: string) => {
      if (id !== undefined && !cancelled()) {
        await transport.send({ jsonrpc: '2.0', id, error: { code: -32603, message: text } })
      }
    }

    async function attempt(auth: Awaited<ReturnType<typeof discover>>):
      Promise<'ok' | 'retry' | 'timeout' | 'cancelled' | 'unauthorized' | 'failed'> {
      let response: Response
      try {
        response = await fetch(auth.url, {
          method: 'POST', redirect: 'error',
          headers: {
            Authorization: auth.authorization, 'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(client ? { 'x-dsh-client': client } : {}),
            'x-dsh-project': encodeURIComponent(process.env.DSH_PROJECT_ROOT ?? process.cwd())
          },
          body: JSON.stringify(message),
          signal
        })
      } catch {
        if (cancelled()) return 'cancelled'
        if (timeout.aborted) return 'timeout'
        return mayRetry ? 'retry' : 'failed'
      }
      if (response.status === 401) {
        await response.body?.cancel()
        return mayRetry ? 'retry' : 'unauthorized'
      }
      if (!response.ok) {
        await response.body?.cancel()
        return 'failed'
      }
      if (id === undefined) {
        await response.body?.cancel()
        return 'ok'
      }
      let raw: unknown
      try { raw = await response.json() } catch (error) {
        if (cancelled()) return 'cancelled'
        if (timeout.aborted) return 'timeout'
        return mayRetry && !(error instanceof SyntaxError) ? 'retry' : 'failed'
      }
      try {
        const reply = JSONRPCMessageSchema.parse(raw)
        if ('method' in reply || reply.id !== id) return 'failed'
        if (cancelled()) return 'cancelled'
        await transport.send(reply)
        return 'ok'
      } catch {
        return 'failed'
      }
    }

    try {
      for (let tries = 0; ; tries++) {
        let auth: Awaited<ReturnType<typeof discover>>
        try {
          // Re-authenticate on every send: the plugin may have reloaded on this
          // port, and an occupied port must never receive the request body.
          auth = await abortable(discover(port), signal)
        } catch {
          if (cancelled()) return
          await report(timeout.aborted
            ? (tries ? '请求超时，重试请求未发送，请重新连接' : '请求超时，未发送，请重新连接')
            : tries ? 'DSH 连接失败，重试请求未发送，请重新连接'
              : 'DSH 连接失败，请求未发送，请重新连接')
          return
        }
        const outcome = await attempt(auth)
        if (outcome === 'ok' || outcome === 'cancelled') return
        if (outcome === 'timeout') {
          await report(tries ? '请求超时，已自动重试一次，请重新连接并检查任务状态'
            : '请求超时，请重新连接并检查任务状态，未自动重试')
          return
        }
        if (outcome === 'retry' && tries === 0) continue
        await report(tries ? 'DSH 连接失败，已自动重试一次，请重新连接并检查任务状态'
          : outcome === 'unauthorized' ? 'DSH 认证失败，请重新连接并检查任务状态，未自动重试'
            : 'DSH 连接失败，请重新连接并检查任务状态，未自动重试')
        return
      }
    } finally {
      if (id !== undefined) pending.delete(id)
    }
  }
  transport.onmessage = message => {
    if ('method' in message && message.method === 'initialize') {
      const info = message.params?.clientInfo as { name?: unknown } | undefined
      client = identifyClient(info?.name)
    }
    void forward(message).catch(() => transport.close())
  }
  await transport.start()
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const usage = new Diagnostic('用法 dsh-agent-mcp setup|update|doctor|uninstall <claude|codex|cursor|opencode|antigravity> 或 connect [--port PORT]')
  const specified = command !== 'connect' && args.length && args[0] !== '--port' ? args.shift() : undefined
  if (command === 'setup' && !specified) throw usage
  if (args.length && (command === 'uninstall' || args.length !== 2 || args[0] !== '--port' || !validPort(args[1]))) throw usage
  const port = args[1]
  if (command === 'connect') return connect(await discover(port))
  const { clientId } = await import('./targets.js')
  const id = clientId(specified ?? 'codex')
  const { codexVersion, installed, manage } = await import('./install.js')
  if (command === 'setup' || command === 'update' || command === 'uninstall') {
    if (id === 'codex' && command !== 'uninstall') console.log(codexVersion())
    console.log(manage(command, id, port))
    return
  }
  if (command !== 'doctor') throw usage
  const state = installed(id)
  console.log(state ? id + ' MCP 配置和 Skill 文件校验通过' : '尚未通过 setup ' + id + ' 安装')
  const selected = port ?? state?.port
  const endpoint = await discover(selected)
  console.log('DSH Agent MCP 认证通过 ' + endpoint.url)
  if (state) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const client = new Client({ name: 'dsh-doctor', version: '1' })
    const transport = new StdioClientTransport({
      command: state.node, args: [state.cli, 'connect', ...(selected ? ['--port', selected] : [])],
      stderr: 'ignore'
    })
    try {
      await client.connect(transport, { timeout: 10000 })
      const { tools } = await client.listTools(undefined, { timeout: 10000 })
      const missing = ['policy', 'models', 'spawn', 'send', 'respond', 'wait', 'list', 'cancel', 'close', 'sessions', 'session_get']
        .map(id => 'dsh_' + id).filter(name => !tools.some(tool => tool.name === name))
      if (missing.length) throw new Diagnostic('当前 DSH 缺少工具 ' + missing.join(', ') + '，请更新并重载插件')
      console.log('STDIO 工具发现通过')
    } catch (error) {
      if (error instanceof Diagnostic) throw error
      throw new Diagnostic('无法通过已安装代理列出工具，请检查路径和插件版本')
    }
    finally { await client.close() }
  }
}

main().catch(error => {
  console.error(error instanceof Diagnostic ? error.message : 'DSH Agent MCP 启动失败')
  process.exitCode = 1
})
