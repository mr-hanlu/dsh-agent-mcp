#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { JSONRPCMessageSchema, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js'
import { Diagnostic, discover, validPort } from './connection.js'

// The plugin uses stateless HTTP with JSON responses. Keep the caller's
// initialization, request IDs and tool schemas intact across the bridge.
async function connect(endpoint: Awaited<ReturnType<typeof discover>>) {
  const transport = new StdioServerTransport()
  const pending = new Map<RequestId, AbortController>()
  const stopped = new AbortController()
  transport.onclose = () => stopped.abort()
  process.stdin.once('end', () => void transport.close())
  transport.onerror = () => console.error('STDIO 消息无效')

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
    try {
      const response = await fetch(endpoint.url, {
        method: 'POST', redirect: 'error',
        headers: {
          Authorization: endpoint.authorization, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify(message),
        signal: AbortSignal.any([controller.signal, stopped.signal, timeout])
      })
      if (!response.ok || id === undefined) {
        await response.body?.cancel()
        if (!response.ok) throw new Error()
        return
      }
      const reply = JSONRPCMessageSchema.parse(await response.json())
      if ('method' in reply || reply.id !== id) throw new Error()
      if (!controller.signal.aborted && !stopped.signal.aborted) await transport.send(reply)
    } catch {
      if (id !== undefined && !controller.signal.aborted && !stopped.signal.aborted) {
        await transport.send({ jsonrpc: '2.0', id, error: {
          code: -32603, message: (timeout.aborted ? '请求超时' : 'DSH 连接失败') + '，请重新连接并检查任务状态，未自动重试'
        } })
      }
    } finally {
      if (id !== undefined) pending.delete(id)
    }
  }
  transport.onmessage = message => { void forward(message).catch(() => transport.close()) }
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
      if (!['models', 'spawn', 'wait', 'list', 'cancel', 'close'].every(id => tools.some(t => t.name === 'dsh_' + id))) throw new Error()
      console.log('STDIO 工具发现通过')
    } catch { throw new Diagnostic('无法通过已安装代理列出工具，请检查路径和插件版本') }
    finally { await client.close() }
  }
}

main().catch(error => {
  console.error(error instanceof Diagnostic ? error.message : 'DSH Agent MCP 启动失败')
  process.exitCode = 1
})
