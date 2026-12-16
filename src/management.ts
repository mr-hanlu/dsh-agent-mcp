import { clientId } from './targets.js'
import { clientStatus, manage } from './install.js'
import { Diagnostic } from './connection.js'

const tracker = Symbol.for('cordis.tracker')
const service = 'dshAgentClients'
const codec = { mode: 'src-json' }
export interface ManagementContext {
  invocation?: { peer: { principal: { kind: string } } }
  provide(name: string, value: object): unknown
  typert: { register(value: object): unknown }
}

// Cordis traces the calling context onto the receiver so authorization uses
// the gateway's peer, never a client-supplied flag or an MCP credential.
class ClientManager {
  [tracker] = { associate: service, property: 'ctx' }
  typertRemote = { service: this, serviceKey: service, namespace: service }
  constructor(readonly ctx: ManagementContext) {}
  execute(action: unknown, client: unknown) {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('Owner required')
    try {
      if (action === 'status') return { clients: clientStatus() }
      if (action !== 'setup' && action !== 'update' && action !== 'uninstall') throw new Diagnostic('不支持的操作')
      manage(action, clientId(client))
      return { clients: clientStatus() }
    } catch (error) {
      return { error: error instanceof Diagnostic ? error.message : '无法操作客户端配置，请检查文件权限和安装记录' }
    }
  }
}

export function registerManagement(ctx: ManagementContext) {
  ctx.provide(service, new ClientManager(ctx))
  ctx.typert.register({
    package: 'dsh-agent-mcp', face: 'host', schemas: [], model: { services: [] },
    invocations: [{
      id: service + '/execute', service, namespace: service, method: 'execute',
      invocation: { kind: 'direct' }, result: codec,
      parameters: ['action', 'client'].map(name => ({ name, wire: name, source: 'json', codec }))
    }]
  })
}
