import { createServer as createHttpServer, request, type Server } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { expect, test } from '@playwright/test'
import { NetworkRelay } from '../src/main/network/relay'
import { parseAuthority, parsePacResult, parseProxyUrl } from '../src/main/network/relayAddress'
import type { Dial } from '../src/main/network/relayDial'
import { relayFallback, relayNetworks } from '../src/shared/networks'
import type { NetworkInterfaceInfo, ProxyConfig } from '../src/shared/types'

// The relay YouTube, Spotify and Telegram go through, so they follow the Networks menu and
// "Use VPN" like downloads do. Pure Node: no window opens.

const net = (id: string, kind: NetworkInterfaceInfo['kind']): NetworkInterfaceInfo => ({
  id,
  device: id,
  displayName: id,
  kind,
  addresses: [{ address: '10.0.0.2', family: 4 }]
})
const wifi = net('en0', 'wifi')
const ethernet = net('en5', 'ethernet')
const vpn = net('utun4', 'vpn')

test.describe('relay network order @smoke', () => {
  test('VPN off: only the connections switched on', () => {
    const order = relayNetworks([wifi, vpn, ethernet], { en5: { off: true } }, false)
    expect(order.map((n) => n.id)).toEqual(['en0'])
  })

  test('VPN on: the tunnel first, then the connections', () => {
    const order = relayNetworks([wifi, vpn, ethernet], {}, true)
    expect(order.map((n) => n.id)).toEqual(['utun4', 'en0', 'en5'])
  })

  test('every connection switched off counts as none switched off', () => {
    const order = relayNetworks([wifi, ethernet], { en0: { off: true }, en5: { off: true } }, false)
    expect(order.map((n) => n.id)).toEqual(['en0', 'en5'])
  })

  test('only a VPN: it is used even with VPN off', () => {
    expect(relayNetworks([vpn], {}, false).map((n) => n.id)).toEqual(['utun4'])
  })

  test('VPN off: the tunnels are the fallback for a blocked site', () => {
    expect(relayFallback([wifi, vpn, ethernet], {}, false).map((n) => n.id)).toEqual(['utun4'])
  })

  test('VPN on, or only a VPN: no fallback, the tunnels are already used', () => {
    expect(relayFallback([wifi, vpn], {}, true)).toEqual([])
    expect(relayFallback([vpn], {}, false)).toEqual([])
  })
})

test.describe('relay parsing @smoke', () => {
  test('proxy URLs', () => {
    expect(parseProxyUrl('socks5://u%40x:p@127.0.0.1:1080')).toEqual({
      enabled: true,
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      username: 'u@x',
      password: 'p'
    })
    expect(parseProxyUrl('http://proxy.lan')?.port).toBe(80)
    expect(parseProxyUrl('ftp://x:1')).toBeUndefined()
    expect(parseProxyUrl('')).toBeUndefined()
  })

  test('PAC answers', () => {
    expect(parsePacResult('PROXY 127.0.0.1:10809; DIRECT')).toMatchObject({
      type: 'http',
      host: '127.0.0.1',
      port: 10809
    })
    expect(parsePacResult('SOCKS5 127.0.0.1:10808')?.type).toBe('socks5')
    expect(parsePacResult('DIRECT')).toBeUndefined()
  })

  test('CONNECT targets', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseAuthority('[2001:db8::1]:443')).toEqual({ host: '2001:db8::1', port: 443 })
    expect(parseAuthority('example.com')).toBeNull()
    expect(parseAuthority('example.com:0')).toBeNull()
  })
})

const listen = (server: Server | ReturnType<typeof createServer>): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  )

test.describe('relay traffic', () => {
  let echo: ReturnType<typeof createServer>
  let echoPort: number
  // A blocking network: lets the connection open, then cuts it at the client's first bytes.
  let cutter: ReturnType<typeof createServer>
  let cutPort: number
  // One that drops them instead: opens, never answers.
  let silent: ReturnType<typeof createServer>
  let silentPort: number
  // And one that is slow: answers, but only after the first-reply wait has run out (a VPN that
  // takes a while to reach a new host).
  let slow: ReturnType<typeof createServer>
  let slowPort: number
  let slowing: Set<string>
  let cutting: Set<string>
  let dropping: Set<string>
  let fallback: NetworkInterfaceInfo[]
  let fellBack: string[]
  let web: Server
  let webPort: number
  let used: string[]
  let failing: Set<string>
  let relay: NetworkRelay
  let networks: NetworkInterfaceInfo[]

  // Every "network" really connects to the local test server; what matters is which one is asked.
  const dial =
    (port: () => number): Dial =>
    async (network) => {
      used.push(network?.id ?? 'system')
      if (network && failing.has(network.id)) throw new Error(`${network.id} is down`)
      const target =
        network && cutting.has(network.id)
          ? cutPort
          : network && dropping.has(network.id)
            ? silentPort
            : network && slowing.has(network.id)
              ? slowPort
              : port()
      return new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port: target })
        socket.once('connect', () => resolve(socket))
        socket.once('error', reject)
      })
    }

  test.beforeEach(async () => {
    echo = createServer((socket) => socket.pipe(socket))
    echoPort = await listen(echo)
    cutter = createServer((socket) => socket.once('data', () => socket.destroy()))
    cutPort = await listen(cutter)
    silent = createServer((socket) => socket.on('data', () => {}))
    silentPort = await listen(silent)
    slow = createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (data) => setTimeout(() => socket.end(data), 600))
    })
    slowPort = await listen(slow)
    slowing = new Set()
    cutting = new Set()
    dropping = new Set()
    fallback = []
    fellBack = []
    web = createHttpServer((req, res) => res.end(`hello ${req.url} via ${req.headers.host}`))
    webPort = await listen(web)
    used = []
    failing = new Set()
    networks = [wifi, ethernet]
  })

  test.afterEach(async () => {
    await relay?.close()
    echo.close()
    cutter.close()
    silent.close()
    slow.close()
    web.close()
  })

  const makeRelay = (port: () => number): NetworkRelay =>
    new NetworkRelay({
      networks: () => networks,
      networkProxy: () => undefined,
      upstream: async () => undefined,
      fallback: () => fallback,
      onFallback: (client, host, network) => fellBack.push(`${client} ${host} ${network.id}`),
      dial: dial(port),
      firstReplyTimeoutMs: 300
    })

  const tunnel = async (
    proxyUrl: string,
    payload = 'ping',
    onOpen?: (socket: Socket) => void,
    sendAfterMs = 0
  ): Promise<string> => {
    const { port } = new URL(proxyUrl)
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: Number(port),
        method: 'CONNECT',
        path: 'example.com:443'
      })
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`))
        socket.once('data', (data) => {
          socket.destroy()
          resolve(data.toString())
        })
        socket.once('close', () => reject(new Error('closed unanswered')))
        onOpen?.(socket)
        setTimeout(() => socket.write(payload), sendAfterMs)
      })
      req.on('error', reject)
      req.end()
    })
  }

  test('CONNECT goes out on the first chosen network', async () => {
    relay = makeRelay(() => echoPort)
    expect(await tunnel(await relay.proxyUrl('youtube'))).toBe('ping')
    expect(used).toEqual(['en0'])
  })

  test('a network that fails hands over to the next one', async () => {
    relay = makeRelay(() => echoPort)
    failing.add('en0')
    expect(await tunnel(await relay.proxyUrl('telegram'))).toBe('ping')
    expect(used).toEqual(['en0', 'en5'])
    // The failed one is tried last for a while.
    used = []
    expect(await tunnel(await relay.proxyUrl('telegram'))).toBe('ping')
    expect(used).toEqual(['en5'])
  })

  test('the choice is read per connection', async () => {
    relay = makeRelay(() => echoPort)
    const url = await relay.proxyUrl('spotify')
    await tunnel(url)
    networks = [vpn, wifi]
    await tunnel(url)
    expect(used).toEqual(['en0', 'utun4'])
  })

  test('no networks known: connects the way the system would', async () => {
    relay = makeRelay(() => echoPort)
    networks = []
    expect(await tunnel(await relay.proxyUrl('youtube'))).toBe('ping')
    expect(used).toEqual(['system'])
  })

  test('plain HTTP in absolute form is forwarded', async () => {
    relay = makeRelay(() => webPort)
    const { port } = new URL(await relay.proxyUrl('youtube'))
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: Number(port),
          path: 'http://media.example/v?id=1',
          headers: { host: 'media.example' }
        },
        (res) => {
          let text = ''
          res.on('data', (chunk) => (text += chunk))
          res.on('end', () => resolve(text))
        }
      )
      req.on('error', reject)
      req.end()
    })
    expect(body).toBe('hello /v?id=1 via media.example')
    expect(used).toEqual(['en0'])
  })

  test('a site cut off on the chosen network opens through the VPN, and the client stays there', async () => {
    relay = makeRelay(() => echoPort)
    cutting.add('en0')
    networks = [wifi]
    fallback = [vpn]
    const url = await relay.proxyUrl('youtube')
    // The client sees one connection: its first bytes are sent again on the VPN.
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['en0', 'utun4'])
    expect(fellBack).toEqual(['youtube example.com utun4'])
    // The next connection of the same client goes to the VPN first: one exit address per run.
    used = []
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['utun4'])
    expect(fellBack).toHaveLength(1)
    // Another client still starts on the chosen network.
    used = []
    expect(await tunnel(await relay.proxyUrl('spotify'))).toBe('ping')
    expect(used).toEqual(['en0', 'utun4'])
  })

  test('a site that works on the chosen network never touches the VPN', async () => {
    relay = makeRelay(() => echoPort)
    networks = [wifi]
    fallback = [vpn]
    expect(await tunnel(await relay.proxyUrl('youtube'))).toBe('ping')
    expect(used).toEqual(['en0'])
    expect(fellBack).toEqual([])
  })

  test('a chosen network that cannot connect hands over to the VPN', async () => {
    relay = makeRelay(() => echoPort)
    failing.add('en0')
    networks = [wifi]
    fallback = [vpn]
    expect(await tunnel(await relay.proxyUrl('telegram'))).toBe('ping')
    expect(used).toEqual(['en0', 'utun4'])
  })

  test('a TLS hello left unanswered moves on to the VPN', async () => {
    relay = makeRelay(() => echoPort)
    dropping.add('en0')
    networks = [wifi]
    fallback = [vpn]
    const hello = '\x16\x03\x01hello'
    expect(await tunnel(await relay.proxyUrl('youtube'), hello)).toBe(hello)
    expect(used).toEqual(['en0', 'utun4'])
  })

  test('a slow VPN is kept while a blocked network is tried, and answers', async () => {
    relay = makeRelay(() => echoPort)
    networks = [wifi]
    fallback = [vpn]
    cutting.add('en0')
    const url = await relay.proxyUrl('youtube')
    const hello = '\x16\x03\x01hello'
    // en0 is blocked: the client moves to the VPN and stays there.
    expect(await tunnel(url, hello)).toBe(hello)
    // The VPN now takes longer than the wait to reach a new host. en0 is tried beside it and
    // resets at once; the VPN's late answer still gets through.
    slowing.add('utun4')
    used = []
    expect(await tunnel(url, hello)).toBe(hello)
    expect(used).toEqual(['utun4', 'en0'])
  })

  test('a slow network and a quick one after it: the quick one answers', async () => {
    relay = makeRelay(() => echoPort)
    slowing.add('en0')
    const hello = '\x16\x03\x01hello'
    const started = Date.now()
    expect(await tunnel(await relay.proxyUrl('youtube'), hello)).toBe(hello)
    expect(used).toEqual(['en0', 'en5'])
    expect(Date.now() - started).toBeLessThan(600)
  })

  test('plain bytes left unanswered are not given up on', async () => {
    relay = makeRelay(() => echoPort)
    dropping.add('en0')
    networks = [wifi]
    fallback = [vpn]
    let client: Socket | undefined
    const waited = tunnel(await relay.proxyUrl('youtube'), 'ping', (socket) => (client = socket))
    const result = await Promise.race([
      waited.then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 900))
    ])
    expect(result).toBe('still waiting')
    expect(used).toEqual(['en0'])
    waited.catch(() => {})
    client?.destroy()
  })

  test('cut off with nowhere else to go: the tunnel closes', async () => {
    relay = makeRelay(() => echoPort)
    cutting.add('en0')
    networks = [wifi]
    await expect(tunnel(await relay.proxyUrl('youtube'))).rejects.toThrow('closed unanswered')
    expect(used).toEqual(['en0'])
  })

  test('cut off on one chosen network: the client stays on the one that worked', async () => {
    relay = makeRelay(() => echoPort)
    cutting.add('en0')
    const url = await relay.proxyUrl('youtube')
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['en0', 'en5'])
    // Media links only work from the address that asked: the next host goes out there too.
    used = []
    cutting.clear()
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['en5'])
    // Choosing other networks in the menu ends the stay.
    used = []
    networks = [wifi]
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['en0'])
  })

  test('a host the VPN cuts off does not move the client off it', async () => {
    relay = makeRelay(() => echoPort)
    networks = [wifi]
    fallback = [vpn]
    const url = await relay.proxyUrl('youtube')
    cutting.add('en0')
    expect(await tunnel(url)).toBe('ping')
    cutting = new Set(['utun4'])
    used = []
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['utun4', 'en0'])
    cutting.clear()
    used = []
    expect(await tunnel(url)).toBe('ping')
    expect(used).toEqual(['utun4'])
  })

  test('a TLS hello sent late is still given its full wait, then moved on', async () => {
    relay = makeRelay(() => echoPort)
    dropping.add('en0')
    networks = [wifi]
    fallback = [vpn]
    const hello = '\x16\x03\x01hello'
    // The first bytes go out after the wait that starts with the connection has run out once.
    expect(await tunnel(await relay.proxyUrl('youtube'), hello, undefined, 450)).toBe(hello)
    expect(used).toEqual(['en0', 'utun4'])
  })

  test("a network's own proxy counts only while it is switched on", async () => {
    const proxy = (host: string, enabled: boolean): ProxyConfig => ({
      enabled,
      type: 'http',
      host,
      port: 8080
    })
    const hosts: (string | undefined)[] = []
    let own = proxy('own', false)
    relay = new NetworkRelay({
      networks: () => [wifi],
      networkProxy: () => own,
      upstream: async () => proxy('manual', true),
      dial: async (_network, _host, _port, through) => {
        hosts.push(through?.host)
        throw new Error('not connecting')
      }
    })
    const open = (): Promise<unknown> =>
      relay.open('youtube', 'example.com', 443, new AbortController().signal).catch(() => {})
    await open()
    own = proxy('own', true)
    await open()
    expect(hosts).toEqual(['manual', 'own'])
  })

  test('a client that stalls still gets the last bytes', async () => {
    // The far end's last small chunk lands while the client's buffers are nearly full, at sizes
    // close enough together that some leave it queued in the relay when the far end closes.
    const last = 9000
    const short: string[] = []
    const one = async (size: number): Promise<void> => {
      const origin = createServer((socket) => {
        socket.on('error', () => {})
        socket.once('data', () => {
          socket.write(Buffer.alloc(size))
          setTimeout(() => socket.end(Buffer.alloc(last)), 200)
        })
      })
      const port = await listen(origin)
      const own = makeRelay(() => port)
      const { port: relayPort } = new URL(await own.proxyUrl('youtube'))
      const got = await new Promise<number>((resolve, reject) => {
        const req = request({
          host: '127.0.0.1',
          port: relayPort,
          method: 'CONNECT',
          path: 'example.com:443'
        })
        req.on('connect', (_res, socket) => {
          let bytes = 0
          socket.pause()
          socket.on('data', (chunk: Buffer) => (bytes += chunk.length))
          socket.pause()
          setTimeout(() => socket.resume(), 600)
          socket.on('error', () => {})
          socket.on('close', () => resolve(bytes))
          socket.write('go')
        })
        req.on('error', reject)
        req.end()
      })
      if (got !== size + last) short.push(`${got} of ${size + last}`)
      await own.close()
      origin.close()
    }
    for (let from = 64; from < 1728; from += 128) {
      await Promise.all(Array.from({ length: 32 }, (_, i) => one((from + i * 4) * 1024)))
    }
    expect(short).toEqual([])
  })

  test('closing the relay ends its open tunnels', async () => {
    relay = makeRelay(() => silentPort)
    const waited = tunnel(await relay.proxyUrl('youtube'))
    waited.catch(() => {})
    await expect.poll(() => used.length).toBe(1)
    await relay.close()
    await expect(waited).rejects.toThrow()
  })

  test('every network down: the client gets 502', async () => {
    relay = makeRelay(() => echoPort)
    failing = new Set(['en0', 'en5'])
    await expect(tunnel(await relay.proxyUrl('youtube'))).rejects.toThrow('status 502')
  })
})
