import { net, session, type Session } from 'electron'
import type { ProxyConfig } from '../../shared/types'
import { prefsOf, loadSettings } from '../settings'
import { proxyArg as tdlProxyArg } from '../telegram/tdlBinary'
import { proxyArg as ytDlpProxyArg } from '../youtube/binary'
import { NetworkRelay, type RelayClient, type RelayDeps } from './relay'
import { parsePacResult, parseProxyUrl } from './relayAddress'
import { log } from '../logger'

// The Electron side of the relay (relay.ts): the one relay main runs, the proxy each client
// would have used without it, and the session Spotify's requests go through.

let shared: NetworkRelay | null = null
let spotifySession: Promise<Session> | null = null

/** The manual proxy `client` would use, as Settings > Proxy gives it. */
async function manualProxy(client: RelayClient): Promise<string | undefined> {
  const prefs = prefsOf(await loadSettings())
  return client === 'telegram' ? tdlProxyArg(prefs) : ytDlpProxyArg(prefs)
}

/**
 * Where a relayed connection goes after it leaves the chosen network:
 * - a manual proxy (Settings > Proxy), as before, for every client that used it;
 * - on System proxy, the system's proxy only while "Use VPN" is on. A VPN app that works as a
 *   system proxy (V2Box, Hiddify) is then the VPN, and switching the VPN off goes around it, as it
 *   does for downloads;
 * - otherwise straight out.
 */
async function upstream(
  client: RelayClient,
  host: string,
  port: number,
  vpnOn: () => boolean
): Promise<ProxyConfig | undefined> {
  const prefs = prefsOf(await loadSettings())
  if (prefs.proxyMode === 'manual') return parseProxyUrl(await manualProxy(client))
  if (prefs.proxyMode !== 'system' || !vpnOn()) return undefined
  const target = port === 80 ? `http://${host}/` : `https://${host}:${port}/`
  try {
    return parsePacResult(await session.defaultSession.resolveProxy(target))
  } catch {
    return undefined
  }
}

/** Starts the relay main's clients use. Called once, when the networks are known. */
export function startRelay(
  deps: Omit<RelayDeps, 'upstream'> & { vpnOn: () => boolean }
): NetworkRelay {
  const { vpnOn, ...rest } = deps
  shared = new NetworkRelay({
    onFallback: (client, host, network) =>
      log.info(
        'network',
        `${client}: ${host} can't be reached on the chosen networks, going through ${network.displayName}`
      ),
    ...rest,
    upstream: (client, host, port) => upstream(client, host, port, vpnOn)
  })
  return shared
}

/**
 * The --proxy value for a yt-dlp or tdl run: the relay, so the run follows the Networks menu and
 * "Use VPN". Without a relay, or with a manual proxy the relay can't go through, the proxy the run
 * used before.
 */
export async function relayProxy(client: RelayClient): Promise<string | undefined> {
  const manual = await manualProxy(client)
  if (!shared || (manual && !parseProxyUrl(manual))) return manual
  try {
    return await shared.proxyUrl(client)
  } catch (error) {
    log.warn('network', 'relay unavailable, connecting directly', { error: String(error) })
    return manual
  }
}

/** net.fetch for Spotify's requests, through the relay. */
export async function relayFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!shared) return net.fetch(url, init)
  const relay = shared
  spotifySession ??= (async () => {
    const ses = session.fromPartition('lightning-relay-spotify')
    const proxy = new URL(await relay.proxyUrl('spotify')).host
    await ses.setProxy({ proxyRules: proxy, proxyBypassRules: '<local>' })
    return ses
  })()
  spotifySession.catch(() => (spotifySession = null))
  return (await spotifySession).fetch(url, init)
}
