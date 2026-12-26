import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-agent-mcp'
export const version: string = createRequire(import.meta.url)('../package.json').version
const base = () => join(homedir(), '.dsh', name)
export const directory = (port: number) => join(base(), String(port))

async function check(path: string, dir = false) {
  const info = await lstat(path)
  if (!(dir ? info.isDirectory() : info.isFile()) ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('Unsafe DSH connection file or directory permissions')
  }
}

async function readToken(dir: string) {
  const file = join(dir, 'token')
  await check(file)
  const token = (await readFile(file, 'utf8')).trim()
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid DSH Agent MCP token file')
  return token
}

export async function loadToken(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await check(dir, true)
  try {
    await writeFile(join(dir, 'token'), randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  return readToken(dir)
}

export function proof(token: string, instance: string, challenge: string) {
  return createHmac('sha256', token).update(instance + ':' + challenge).digest('hex')
}

export async function publish(port: number, instance: string) {
  const file = join(directory(port), 'connection.json')
  const tmp = file + '.' + instance
  try {
    await writeFile(tmp, JSON.stringify({ protocol: 1, version, instance, port }), { flag: 'wx', mode: 0o600 })
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  // The listener still owns the port while its record is removed.
  return async () => {
    if (JSON.parse(await readFile(file, 'utf8')).instance === instance) await unlink(file)
  }
}

export class Diagnostic extends Error {}
export function validPort(value: string) {
  return /^[1-9]\d{3,4}$/.test(value) && +value >= 1024 && +value <= 65535
}

async function probe(port: number) {
  const dir = directory(port)
  const file = join(dir, 'connection.json')
  try {
    await check(dir, true)
    await check(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Diagnostic('连接目录或文件权限异常')
  }
  const record = await readFile(file, 'utf8').then(JSON.parse).catch(() => null)
  if (record?.port !== port || !/^[a-f0-9-]{36}$/.test(record.instance)) throw new Diagnostic('连接信息无效')
  if (record.protocol !== 1) throw new Diagnostic('连接协议版本不兼容，请同步更新插件和代理')
  const token = await readToken(dir).catch(() => { throw new Diagnostic('令牌缺失、格式或权限异常') })
  const origin = 'http://127.0.0.1:' + port
  const challenge = randomUUID()
  const response = await fetch(origin + '/health', {
    headers: { 'x-dsh-challenge': challenge }, redirect: 'manual', signal: AbortSignal.timeout(2000)
  }).catch(() => { throw new Diagnostic('连接信息过期或服务无响应，请检查 DSH') })
  await response.body?.cancel()
  if (response.status !== 401 || !response.headers.has('x-dsh-proof')) throw new Diagnostic('端口被其他服务占用或插件不兼容')
  if (response.headers.get('x-dsh-instance') !== record.instance) throw new Diagnostic('实例信息过期')
  if (response.headers.get('x-dsh-proof') !== proof(token, record.instance, challenge)) throw new Diagnostic('认证失败，请检查令牌并重载插件')
  return { port, url: origin + '/mcp', authorization: 'Bearer ' + proof(token, record.instance, 'proxy') }
}

export async function discover(selected?: string) {
  if (selected !== undefined && !validPort(selected)) throw new Diagnostic('端口必须为 1024–65535')
  const ports = selected ? [selected] : (await readdir(base()).catch(e => {
    if (e.code === 'ENOENT') return []
    throw new Diagnostic('无法读取连接目录')
  })).filter(validPort)
  const failures: string[] = []
  const live = []
  for (const port of ports) {
    try {
      const endpoint = await probe(+port)
      if (endpoint) live.push(endpoint)
    } catch (e) {
      failures.push(port + ' ' + (e instanceof Diagnostic ? e.message : '检查失败'))
    }
  }
  if (live.length > 1) throw new Diagnostic('多个实例，请使用 --port 指定端口 ' + live.map(x => x.port).join(', '))
  if (!live.length) throw new Diagnostic(failures.join('\n') || '未发现实例，请启动 DSH 并启用新版插件')
  return live[0]
}
