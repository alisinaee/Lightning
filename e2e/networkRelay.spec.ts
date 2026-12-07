import { createServer as createHttpServer, request, type Server } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { expect, test } from '@playwright/test'
import {
  NetworkRelay,
  parseAuthority,
  parsePacResult,
  parseProxyUrl,
  type Dial
} from '../src/main/network/relay'
import { relayNetworks } from '../src/shared/networks'
import type { NetworkInterfaceInfo } from '../src/shared/types'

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
      return new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port: port() })
        socket.once('connect', () => resolve(socket))
        socket.once('error', reject)
      })
    }

  test.beforeEach(async () => {
    echo = createServer((socket) => socket.pipe(socket))
    echoPort = await listen(echo)
    web = createHttpServer((req, res) => res.end(`hello ${req.url} via ${req.headers.host}`))
    webPort = await listen(web)
    used = []
    failing = new Set()
    networks = [wifi, ethernet]
  })

  test.afterEach(async () => {
    await relay?.close()
    echo.close()
    web.close()
  })

  const makeRelay = (port: () => number): NetworkRelay =>
    new NetworkRelay({
      networks: () => networks,
      networkProxy: () => undefined,
      upstream: async () => undefined,
      dial: dial(port)
    })

  const tunnel = async (proxyUrl: string): Promise<string> => {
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
        socket.write('ping')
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

  test('every network down: the client gets 502', async () => {
    relay = makeRelay(() => echoPort)
    failing = new Set(['en0', 'en5'])
    await expect(tunnel(await relay.proxyUrl('youtube'))).rejects.toThrow('status 502')
  })
})
