import type { ProxyConfig } from '../../shared/types'
import { targetHost } from './routes'

// The addresses the relay (relay.ts) is given as text: proxies, PAC answers and CONNECT targets.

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
