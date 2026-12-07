import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { connect, isIP, type AddressInfo, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { NetworkInterfaceInfo, ProxyConfig } from '../../shared/types'
import { connectOnInterface, systemResolve, targetHost, type ResolveHost } from './routes'
import { createProxyConnection } from './proxyTunnel'

// yt-dlp (YouTube, Spotify's audio, SoundCloud), tdl (Telegram) and Spotify's own requests run
// outside the download engine, so they can't pin their sockets to a network the way a download
// does (see deviceBinding.ts). They are pointed at this relay instead: an HTTP proxy on loopback
// whose every outgoing connection leaves through the networks chosen in the Networks menu, the VPN
// tunnel only while "Use VPN" is on. The choice is read per connection, so switching a network or
// the VPN takes effect on the next connection, with nothing to restart.
//
// All connections go out on the first network that works, not spread across several: a YouTube
// media link is signed for the address that asked for it, so a second network would be refused.

const CONNECT_TIMEOUT_MS = 15_000
/** A network that just failed is tried last for this long, so a dead one doesn't cost every
 * connection its timeout. */
const FAILED_PENALTY_MS = 30_000

/** Who is asking: each has its own proxy rules (see `upstream`). */
export type RelayClient = 'youtube' | 'spotify' | 'telegram'

/** One way out for a connection: a network, through a proxy or not. */
export type Dial = (
  network: NetworkInterfaceInfo | undefined,
  host: string,
  port: number,
  proxy: ProxyConfig | undefined,
  signal: AbortSignal
) => Promise<Socket>

export interface RelayDeps {
  /** The networks to use now, best first. Empty: connect the way the system would. */
  networks(): NetworkInterfaceInfo[]
  /** A network's own proxy from its settings, used over `upstream` when it is on. */
  networkProxy(id: string): ProxyConfig | undefined
  /** The proxy `client` should go through to reach host:port, if any. */
  upstream(client: RelayClient, host: string, port: number): Promise<ProxyConfig | undefined>
  resolveHost?: ResolveHost
  /** Test seam: how a single connection is opened. */
  dial?: Dial
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || host.startsWith('127.')

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError')

/** A proxy written as a URL (`socks5://user:pass@host:1080`, `http://host:8080`), or undefined
 * when it isn't one this relay can go through. */
export function parseProxyUrl(text: string | undefined): ProxyConfig | undefined {
  if (!text?.trim()) return undefined
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    return undefined
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  const type =
    scheme === 'socks5' || scheme === 'socks5h' || scheme === 'socks'
      ? 'socks5'
      : scheme === 'socks4' || scheme === 'socks4a'
        ? 'socks4'
        : scheme === 'http' || scheme === 'https'
          ? scheme
          : undefined
  const host = targetHost(url)
  if (!type || !host) return undefined
  const fallbackPort = type === 'http' ? 80 : type === 'https' ? 443 : 1080
  return {
    enabled: true,
    type,
    host,
    port: url.port ? Number(url.port) : fallbackPort,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined
  }
}

/** The first proxy in a PAC answer (`PROXY h:p; DIRECT`, `SOCKS5 h:p`), or undefined for DIRECT. */
export function parsePacResult(text: string): ProxyConfig | undefined {
  const first = text.split(';')[0]?.trim() ?? ''
  const [kind = '', address = ''] = first.split(/\s+/)
  const scheme = {
    PROXY: 'http',
    HTTP: 'http',
    HTTPS: 'https',
    SOCKS: 'socks5',
    SOCKS5: 'socks5',
    SOCKS4: 'socks4'
  }[kind.toUpperCase()]
  return scheme && address ? parseProxyUrl(`${scheme}://${address}`) : undefined
}

/** host:port of a CONNECT request, IPv6 in brackets. */
export function parseAuthority(text: string | undefined): { host: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(text ?? '')
  if (!match) return null
  const port = Number(match[3])
  if (port < 1 || port > 65535) return null
  return { host: match[1] ?? match[2], port }
}

const defaultDial =
  (resolveHost: ResolveHost): Dial =>
  async (network, host, port, proxy, signal) => {
    if (network) {
      return connectOnInterface(
        network,
        host,
        port,
        null,
        CONNECT_TIMEOUT_MS,
        signal,
        resolveHost,
        proxy
      )
    }
    if (proxy) {
      return (await createProxyConnection(
        undefined,
        host,
        port,
        false,
        proxy,
        undefined,
        signal
      )) as Socket
    }
    return new Promise<Socket>((resolve, reject) => {
      const socket = connect({ host, port })
      const timer = setTimeout(
        () => fail(new Error('Connection stalled: could not connect')),
        CONNECT_TIMEOUT_MS
      )
      const fail = (error: Error): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        socket.destroy()
        reject(error)
      }
      const onAbort = (): void => fail(abortError())
      signal.addEventListener('abort', onAbort, { once: true })
      socket.once('error', fail)
      socket.once('connect', () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        socket.off('error', fail)
        resolve(socket)
      })
    })
  }

export class NetworkRelay {
  private readonly servers = new Map<RelayClient, Promise<{ server: Server; port: number }>>()
  private readonly failedAt = new Map<string, number>()
  private readonly dial: Dial

  constructor(private readonly deps: RelayDeps) {
    this.dial = deps.dial ?? defaultDial(deps.resolveHost ?? systemResolve)
  }

  /** `http://127.0.0.1:port` of the relay for `client`, started on first use. */
  async proxyUrl(client: RelayClient): Promise<string> {
    const { port } = await this.listen(client)
    return `http://127.0.0.1:${port}`
  }

  /** A connection to host:port for `client`, out through the first chosen network that answers. */
  async open(
    client: RelayClient,
    host: string,
    port: number,
    signal: AbortSignal
  ): Promise<Socket> {
    if (isLoopback(host)) return this.dial(undefined, host, port, undefined, signal)
    const now = Date.now()
    const recent = (id: string): boolean =>
      now - (this.failedAt.get(id) ?? -Infinity) < FAILED_PENALTY_MS
    const listed = this.deps.networks()
    const ordered = [...listed.filter((n) => !recent(n.id)), ...listed.filter((n) => recent(n.id))]
    if (ordered.length === 0) {
      return this.dial(undefined, host, port, await this.deps.upstream(client, host, port), signal)
    }
    let lastError: unknown = new Error('Connection failed')
    for (const network of ordered) {
      if (signal.aborted) throw abortError()
      try {
        const proxy =
          this.deps.networkProxy(network.id) ?? (await this.deps.upstream(client, host, port))
        const socket = await this.dial(network, host, port, proxy, signal)
        this.failedAt.delete(network.id)
        return socket
      } catch (error) {
        if (signal.aborted) throw error
        this.failedAt.set(network.id, Date.now())
        lastError = error
      }
    }
    throw lastError
  }

  async close(): Promise<void> {
    const running = [...this.servers.values()]
    this.servers.clear()
    await Promise.all(
      running.map(async (entry) => {
        const { server } = await entry.catch(() => ({ server: null }))
        if (!server) return
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
    )
  }

  private listen(client: RelayClient): Promise<{ server: Server; port: number }> {
    let entry = this.servers.get(client)
    if (!entry) {
      entry = new Promise((resolve, reject) => {
        const server = createServer((req, res) => void this.forward(client, req, res))
        server.on(
          'connect',
          (req: IncomingMessage, socket: Duplex, head: Buffer) =>
            void this.tunnel(client, req, socket, head)
        )
        server.on('clientError', (_error, socket) => socket.destroy())
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          server.unref()
          resolve({ server, port: (server.address() as AddressInfo).port })
        })
      })
      entry.catch(() => this.servers.delete(client))
      this.servers.set(client, entry)
    }
    return entry
  }

  /** CONNECT host:port: a raw tunnel, which HTTPS and Telegram's own protocol both use. */
  private async tunnel(
    client: RelayClient,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    socket.on('error', () => socket.destroy())
    const target = parseAuthority(req.url)
    if (!target) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const controller = new AbortController()
    const onGone = (): void => controller.abort()
    socket.once('close', onGone)
    let upstream: Socket
    try {
      upstream = await this.open(client, target.host, target.port, controller.signal)
    } catch {
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    } finally {
      socket.off('close', onGone)
    }
    if (socket.destroyed) {
      upstream.destroy()
      return
    }
    upstream.setNoDelay(true)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    upstream.on('error', () => socket.destroy())
    upstream.once('close', () => socket.destroy())
    socket.once('close', () => upstream.destroy())
    upstream.pipe(socket)
    socket.pipe(upstream)
  }

  /** A plain-HTTP request in absolute form (`GET http://host/path`), passed on unchanged. */
  private async forward(
    client: RelayClient,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      res.writeHead(400).end()
      return
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end()
      return
    }
    const host = targetHost(url)
    const port = url.port ? Number(url.port) : 80
    const controller = new AbortController()
    const onGone = (): void => controller.abort()
    res.once('close', onGone)
    let socket: Socket
    try {
      socket = await this.open(client, host, port, controller.signal)
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end()
      return
    } finally {
      res.off('close', onGone)
    }
    if (res.destroyed) {
      socket.destroy()
      return
    }
    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    // One request per outgoing connection keeps the routing choice fresh for the next one.
    headers.connection = 'close'
    if (!headers.host) headers.host = isIP(host) === 6 ? `[${host}]:${port}` : url.host
    const out = httpRequest({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => socket
    })
    out.on('response', (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, reply.headers)
      reply.pipe(res)
      reply.on('error', () => res.destroy())
    })
    out.on('error', () => {
      socket.destroy()
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    res.once('close', () => out.destroy())
    req.pipe(out)
  }
}
