import type { NetworkInterfaceInfo, NetworkPreferences } from './types'

/** A proxy server as the Proxy settings take it: `host`, `host:port`, or either behind a
 * `scheme://`. Nothing that could add a rule of its own (`;`, `=`, spaces, a path). */
export const isProxyAddress = (value: string): boolean =>
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?[\w.-]+(?::\d{1,5})?$/i.test(value)

/** Off by the user's saved choice for that network. */
export function isNetworkOff(
  iface: Pick<NetworkInterfaceInfo, 'id'>,
  preferences: NetworkPreferences
): boolean {
  return preferences[iface.id]?.off === true
}

/** The networks a download may use. VPN tunnels are left out unless "Use VPN for downloads" is
 * on. If that would leave none (say, only a VPN is connected), all of them, so a download can
 * still start. */
export function selectableNetworks<T extends Pick<NetworkInterfaceInfo, 'kind'>>(
  interfaces: T[],
  useVpn: boolean
): T[] {
  if (useVpn) return interfaces
  const real = interfaces.filter((iface) => iface.kind !== 'vpn')
  return real.length > 0 ? real : interfaces
}

/** The networks on by default: those the user hasn't switched off. If every one is off, all of
 * them, so a download can still start. */
export function defaultNetworkIds(
  interfaces: Pick<NetworkInterfaceInfo, 'id' | 'kind'>[],
  preferences: NetworkPreferences,
  useVpn: boolean
): string[] {
  const usable = selectableNetworks(interfaces, useVpn)
  const on = usable.filter((iface) => !isNetworkOff(iface, preferences))
  return (on.length > 0 ? on : usable).map((iface) => iface.id)
}

/** A VPN tunnel is not a connection. It is one layer over the real connections, switched by
 * "Use VPN for downloads", so it never appears in a list of connections. */
export function isVpn(item: { kind: NetworkInterfaceInfo['kind'] }): boolean {
  return item.kind === 'vpn'
}

/** The real connections: everything but VPN tunnels. Every list of connections goes through this
 * (the store keeps it as `interfaces`). */
export function connectionsOnly<T extends { kind: NetworkInterfaceInfo['kind'] }>(
  interfaces: T[]
): T[] {
  return interfaces.filter((item) => !isVpn(item))
}

/** The ids a download is started on: the chosen connections, plus the VPN tunnels when the VPN
 * layer is on (or when a VPN is all there is, so a download can still start). */
export function withVpnLayer(
  connectionIds: string[],
  all: Pick<NetworkInterfaceInfo, 'id' | 'kind'>[],
  useVpn: boolean
): string[] {
  const tunnels = all.filter(isVpn).map((item) => item.id)
  if (tunnels.length === 0) return connectionIds
  if (useVpn || connectionIds.length === 0) return [...connectionIds, ...tunnels]
  return connectionIds
}

/** The networks the relay for yt-dlp, tdl and Spotify uses (see main/network/relay.ts), best
 * first: the VPN tunnels while "Use VPN" is on, then the connections switched on in the Networks
 * menu. The same rules as a new download: every connection when all are switched off, and the
 * tunnels when they are all there is. */
export function relayNetworks<T extends Pick<NetworkInterfaceInfo, 'id' | 'kind'>>(
  interfaces: T[],
  preferences: NetworkPreferences,
  useVpn: boolean
): T[] {
  const connections = connectionsOnly(interfaces)
  const on = connections.filter((item) => !isNetworkOff(item, preferences))
  const chosen = on.length > 0 ? on : connections
  const tunnels = useVpn || chosen.length === 0 ? interfaces.filter(isVpn) : []
  return [...tunnels, ...chosen]
}

/** Where the relay turns when every network of `relayNetworks` fails to reach a site, or reaches
 * it and is cut off before an answer (a site blocked there): the VPN tunnels left out because
 * "Use VPN" is off. Before the relay, yt-dlp went through them like everything else not pinned to
 * a network, so a site that only opens through the VPN still opens. */
export function relayFallback<T extends Pick<NetworkInterfaceInfo, 'id' | 'kind'>>(
  interfaces: T[],
  preferences: NetworkPreferences,
  useVpn: boolean
): T[] {
  const used = new Set(relayNetworks(interfaces, preferences, useVpn).map((item) => item.id))
  return interfaces.filter((item) => isVpn(item) && !used.has(item.id))
}
