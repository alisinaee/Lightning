import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { isIP, type AddressInfo, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { NetworkInterfaceInfo, ProxyConfig } from '../../shared/types'
import { parseAuthority } from './relayAddress'
import { abortError, defaultDial, type Dial } from './relayDial'
import { firstAnswer, joinTunnel } from './relayTunnel'
import { systemResolve, targetHost, type ResolveHost } from './routes'

// yt-dlp (YouTube, Spotify's audio, SoundCloud), tdl (Telegram) and Spotify's own requests run
// outside the download engine, so they can't pin their sockets to a network the way a download
// does (see deviceBinding.ts). They are pointed at this relay instead: an HTTP proxy on loopback
// whose every outgoing connection leaves through the networks chosen in the Networks menu, the VPN
// tunnel only while "Use VPN" is on. The choice is read per connection, so switching a network or
// the VPN takes effect on the next connection, with nothing to restart.
//
// All connections go out on the first network that works, not spread across several: a YouTube
// media link is signed for the address that asked for it, so a second network would be refused.
//
// A site blocked on the chosen networks (YouTube on a censored line) is reached through the VPN
// tunnels even while "Use VPN" is off: they are the fallback, tried when every chosen network
// fails to connect, or connects and is cut off before the site answers (a TLS reset). The client
// then stays on the network that worked for a while, so one run keeps one exit address.
//
// relayAddress.ts reads the addresses, relayDial.ts opens one connection, and relayTunnel.ts
// carries a tunnel's bytes; this file picks the way out and serves the clients.

/** A network that just failed is tried last for this long, so a dead one doesn't cost every
 * connection its timeout. */
const FAILED_PENALTY_MS = 30_000
/** A TLS hello left without any answer this long may be dropped by a blocking network: the next
 * way out, when there is one, is tried beside it, and the first to answer is used. A VPN can take
 * this long to reach a new host, so the slow connection is not given up. */
const FIRST_REPLY_TIMEOUT_MS = 10_000
/** After a client was moved to another network, it goes out there first for this long, renewed on
 * every use: YouTube's media links only work from the address that asked for them. */
const STAY_MS = 10 * 60_000

/** Who is asking: each has its own proxy rules (see `upstream`). */
export type RelayClient = 'youtube' | 'spotify' | 'telegram'

export interface RelayDeps {
  /** The networks to use now, best first. Empty: connect the way the system would. */
  networks(): NetworkInterfaceInfo[]
  /** A network's own proxy from its settings, used over `upstream` when it is on. */
  networkProxy(id: string): ProxyConfig | undefined
  /** The proxy `client` should go through to reach host:port, if any. */
  upstream(client: RelayClient, host: string, port: number): Promise<ProxyConfig | undefined>
  /** Where to go when every network of `networks` failed to reach a host, or reached it and was
   * cut off before it answered: the VPN tunnels left out while "Use VPN" is off. */
  fallback?(): NetworkInterfaceInfo[]
  /** Told when `client` starts going out through the fallback. */
  onFallback?(client: RelayClient, host: string, network: NetworkInterfaceInfo): void
  resolveHost?: ResolveHost
  /** Test seam: how a single connection is opened. */
  dial?: Dial
  /** Test seam: FIRST_REPLY_TIMEOUT_MS. */
  firstReplyTimeoutMs?: number
}

/** One way out: a network (none: the way the system would connect), and whether it is a fallback
 * rather than one of the chosen networks. */
interface Route {
  network: NetworkInterfaceInfo | undefined
  fallback: boolean
}

/** A connection that is open, the route it took, and the routes still left to try after it. */
interface Opened {
  socket: Socket
  route: Route
  rest: Route[]
}

/** The network a client was moved to, and until when it goes out there first. */
interface Stay {
  networkId: string
  /** It is a fallback, reached because no chosen network would do. */
  fallback: boolean
  /** The chosen networks at the time: choosing others in the Networks menu ends the stay. */
  chosen: string
  until: number
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || host.startsWith('127.')

export class NetworkRelay {
  private readonly servers = new Map<RelayClient, Promise<{ server: Server; port: number }>>()
  private readonly failedAt = new Map<string, number>()
  private readonly stays = new Map<RelayClient, Stay>()
  /** Clients' sockets handed over by CONNECT, which the server no longer closes itself. */
  private readonly tunnels = new Set<Duplex>()
  private readonly dial: Dial
  private readonly firstReplyTimeoutMs: number

  constructor(private readonly deps: RelayDeps) {
    this.dial = deps.dial ?? defaultDial(deps.resolveHost ?? systemResolve)
    this.firstReplyTimeoutMs = deps.firstReplyTimeoutMs ?? FIRST_REPLY_TIMEOUT_MS
  }

  /** `http://127.0.0.1:port` of the relay for `client`, started on first use. */
  async proxyUrl(client: RelayClient): Promise<string> {
    const { port } = await this.listen(client)
    return `http://127.0.0.1:${port}`
  }

  /** A connection to host:port for `client`, out through the first chosen network that answers,
   * or the fallback when none does. */
  async open(
    client: RelayClient,
    host: string,
    port: number,
    signal: AbortSignal
  ): Promise<Socket> {
    const opened = await this.openOn(client, host, port, this.routes(client, host), signal)
    this.settled(client, host, opened.route, false)
    return opened.socket
  }

  /** The ways out for a connection, best first: the chosen networks (a recently failed one last),
   * then the fallback. The network `client` is staying on comes before them all, unless it just
   * failed. */
  private routes(client: RelayClient, host: string): Route[] {
    if (isLoopback(host)) return [{ network: undefined, fallback: false }]
    const now = Date.now()
    const recent = (id: string): boolean =>
      now - (this.failedAt.get(id) ?? -Infinity) < FAILED_PENALTY_MS
    const listed = this.deps.networks()
    const known = new Set(listed.map((network) => network.id))
    const spare = (this.deps.fallback?.() ?? []).filter((network) => !known.has(network.id))
    const routes: Route[] = [
      ...listed.filter((network) => !recent(network.id)),
      ...listed.filter((network) => recent(network.id))
    ].map((network) => ({ network, fallback: false }))
    if (routes.length === 0) routes.push({ network: undefined, fallback: false })
    routes.push(...spare.map((network) => ({ network, fallback: true })))

    const stay = this.stayOf(client)
    const at = routes.findIndex(({ network }) => network && network.id === stay?.networkId)
    if (at > 0 && !recent(stay!.networkId)) routes.unshift(...routes.splice(at, 1))
    return routes
  }

  /** The chosen networks, to tell when the person has chosen others. */
  private chosenKey(): string {
    return this.deps
      .networks()
      .map((network) => network.id)
      .join(' ')
  }

  /** Where `client` is staying now: not past its time, and only while that network is there (a VPN
   * that reconnects comes back as another one). */
  private stayOf(client: RelayClient): Stay | undefined {
    const stay = this.stays.get(client)
    if (!stay || Date.now() >= stay.until || stay.chosen !== this.chosenKey()) return undefined
    const there = [...this.deps.networks(), ...(this.deps.fallback?.() ?? [])]
    return there.some((network) => network.id === stay.networkId) ? stay : undefined
  }

  /** The proxy for a connection: the network's own when it is switched on, else the client's. */
  private async proxyFor(
    client: RelayClient,
    host: string,
    port: number,
    network: NetworkInterfaceInfo | undefined
  ): Promise<ProxyConfig | undefined> {
    if (isLoopback(host)) return undefined
    const own = network && this.deps.networkProxy(network.id)
    return own?.enabled ? own : this.deps.upstream(client, host, port)
  }

  /** Opens host:port on the first of `routes` that connects. */
  private async openOn(
    client: RelayClient,
    host: string,
    port: number,
    routes: Route[],
    signal: AbortSignal
  ): Promise<Opened> {
    let lastError: unknown = new Error('Connection failed')
    for (const [index, route] of routes.entries()) {
      if (signal.aborted) throw abortError()
      const { network } = route
      try {
        const proxy = await this.proxyFor(client, host, port, network)
        const socket = await this.dial(network, host, port, proxy, signal)
        if (network) this.failedAt.delete(network.id)
        return { socket, route, rest: routes.slice(index + 1) }
      } catch (error) {
        if (signal.aborted) throw error
        if (network) this.failedAt.set(network.id, Date.now())
        lastError = error
      }
    }
    throw lastError
  }

  /** A connection for `client` is in use on `route`. One on the fallback, or on a network it was
   * moved to because another cut it off, keeps the client there. Nothing takes it off early: a
   * run's other connections may still be open there, and a host that works on the first network
   * would otherwise switch the exit under them. Only needing the fallback does, as no chosen
   * network would do then. */
  private settled(
    client: RelayClient,
    host: string,
    { network, fallback }: Route,
    cutOff: boolean
  ): void {
    if (!network) return
    const stay = this.stayOf(client)
    const staying = stay?.networkId === network.id
    const moves = stay ? fallback && !stay.fallback : fallback || cutOff
    if (!staying && !moves) return
    this.stays.set(client, {
      networkId: network.id,
      fallback,
      chosen: this.chosenKey(),
      until: Date.now() + STAY_MS
    })
    if (!staying && fallback) this.deps.onFallback?.(client, host, network)
  }

  async close(): Promise<void> {
    const running = [...this.servers.values()]
    this.servers.clear()
    for (const socket of this.tunnels) socket.destroy()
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
    this.tunnels.add(socket)
    socket.once('close', () => this.tunnels.delete(socket))
    const target = parseAuthority(req.url)
    if (!target) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const { host, port } = target
    const controller = new AbortController()
    const onGone = (): void => controller.abort()
    socket.once('close', onGone)
    let opened: Opened
    try {
      opened = await this.openOn(client, host, port, this.routes(client, host), controller.signal)
    } catch {
      socket.off('close', onGone)
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    }
    if (socket.destroyed) {
      opened.socket.destroy()
      return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')

    const answer = await firstAnswer(
      socket,
      head,
      opened,
      ({ rest }) => this.openOn(client, host, port, rest, controller.signal),
      this.firstReplyTimeoutMs
    )
    socket.off('close', onGone)
    if (!answer) return
    this.settled(client, host, answer.opened.route, answer.cutOff)
    joinTunnel(socket, answer.opened.socket, answer.first)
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
