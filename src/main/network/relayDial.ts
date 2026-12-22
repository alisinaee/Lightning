import { connect, type Socket } from 'node:net'
import type { NetworkInterfaceInfo, ProxyConfig } from '../../shared/types'
import { createProxyConnection } from './proxyTunnel'
import { connectOnInterface, type ResolveHost } from './routes'

// How the relay (relay.ts) opens a single connection.

const CONNECT_TIMEOUT_MS = 15_000

export const abortError = (): DOMException => new DOMException('Aborted', 'AbortError')

/** One way out for a connection: a network, through a proxy or not. */
export type Dial = (
  network: NetworkInterfaceInfo | undefined,
  host: string,
  port: number,
  proxy: ProxyConfig | undefined,
  signal: AbortSignal
) => Promise<Socket>

export const defaultDial =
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
