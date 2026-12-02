import { expect, test } from '@playwright/test'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createServerProvider,
  isLocalOrPrivateHost,
  serverBase,
  testServer
} from '../src/main/spotify/providers/server'
import type { ProviderContext, ProviderResult } from '../src/main/spotify/providers/types'
import { verifyAudio } from '../src/main/spotify/verify'
import type { SpotifyTrackMeta } from '../src/shared/spotify'
import { ffmpeg, makeFake, makePreview, makeReal16, makeReal24 } from './spotifyAudioFixtures'

// The "Your server" provider against a fixture HTTP server (node http), then verify.ts on what it
// returned. Node only, no Electron.

let root: string
let files: Record<string, string>
let main: Server
let other: Server
let base: string
let otherHits = 0
const seen: Array<{ url: string; auth?: string }> = []

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  )

async function send(res: ServerResponse, file: string, type = 'audio/flac'): Promise<void> {
  const body = await readFile(file)
  res.writeHead(200, { 'content-type': type, 'content-length': body.length })
  res.end(body)
}

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-server-'))
  files = {
    real16: makeReal16(root),
    real24: makeReal24(root),
    fake: makeFake(root),
    preview: makePreview(root)
  }
  other = createServer((_req, res) => {
    otherHits++
    res.writeHead(200, { 'content-type': 'audio/flac' })
    res.end('fLaC')
  })
  const otherPort = await listen(other)
  main = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x')
      seen.push({ url: req.url ?? '', auth: req.headers.authorization })
      if (url.pathname === '/v1/health') {
        if (req.headers.authorization !== 'Bearer secret') {
          res.writeHead(401).end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ name: 'My FLAC box', qualities: ['hires', 'lossless'] }))
        return
      }
      if (url.pathname === '/files/real16') return send(res, files.real16)
      if (url.pathname !== '/v1/track') {
        res.writeHead(404).end()
        return
      }
      if (req.headers.authorization !== 'Bearer secret') {
        res.writeHead(401).end()
        return
      }
      const isrc = url.searchParams.get('isrc')
      const quality = url.searchParams.get('quality')
      switch (isrc) {
        case 'REAL16':
          return send(res, files.real16)
        case 'REAL24':
          return quality === 'hires' ? send(res, files.real24) : send(res, files.real16)
        case 'LADDER':
          // No Hi-Res on offer: only plain lossless.
          if (quality === 'hires') {
            res.writeHead(404).end()
            return
          }
          return send(res, files.real16)
        case 'FAKE':
          return send(res, files.fake)
        case 'PREVIEW':
          return send(res, files.preview)
        case 'HTML':
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html><body>Sign in to continue</body></html>')
          return
        case 'HTMLAUDIO':
          // Claims to be audio but is a web page.
          res.writeHead(200, { 'content-type': 'audio/flac' })
          res.end('<html><body>Sign in to continue</body></html>')
          return
        case 'CROSS':
          res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/steal` })
          res.end()
          return
        case 'SAME':
          res.writeHead(302, { location: '/files/real16' })
          res.end()
          return
        case 'HUGE':
          res.writeHead(200, { 'content-type': 'audio/flac', 'content-length': String(500e6) })
          res.flushHeaders()
          return
        case 'BUSY':
          res.writeHead(503).end()
          return
        default:
          res.writeHead(404).end()
      }
    })()
  })
  base = `http://127.0.0.1:${await listen(main)}`
})

test.afterAll(async () => {
  main.closeAllConnections()
  main.close()
  other.close()
  await rm(root, { recursive: true, force: true })
})

const track = (isrc: string, durationMs = 6000): SpotifyTrackMeta => ({
  id: `sp${isrc}`,
  isrc,
  title: 'Song',
  artists: ['Tester'],
  album: 'Album',
  durationMs
})

async function fetchTrack(
  isrc: string,
  options: { key?: string | undefined; baseUrl?: string; durationMs?: number } = {}
): Promise<{ result: ProviderResult; phases: string[] }> {
  const tmpDir = await mkdtemp(join(root, 'tmp-'))
  const phases: string[] = []
  const provider = createServerProvider({
    baseUrl: () => options.baseUrl ?? base,
    key: async () => ('key' in options ? options.key : 'secret'),
    fetch: (url, init) => fetch(url, init)
  })
  const ctx = {
    track: track(isrc, options.durationMs),
    state: { i: 0, s: 'queued' },
    container: 'auto',
    tmpDir,
    signal: new AbortController().signal,
    onPhase: (phase: string) => phases.push(phase),
    onProgress: () => {}
  } as ProviderContext
  return { result: await provider.fetch(ctx), phases }
}

test('URL rules: https, or http only to loopback and private addresses', () => {
  const ok = [
    'https://music.example.com',
    'http://127.0.0.1:8080',
    'http://localhost:3000/api',
    'http://192.168.1.20',
    'http://10.1.2.3',
    'http://172.16.0.9',
    'http://172.31.255.1',
    'http://[::1]:9000',
    'http://[fd12:3456::1]'
  ]
  const bad = [
    'http://example.com',
    'http://172.32.0.1',
    'http://8.8.8.8',
    'http://192.169.1.1',
    'http://[2001:db8::1]',
    'ftp://127.0.0.1',
    'https://user:pass@example.com',
    'not a url',
    ''
  ]
  for (const url of ok) expect(serverBase(url), url).not.toBeNull()
  for (const url of bad) expect(serverBase(url), url).toBeNull()
  expect(isLocalOrPrivateHost('127.5.5.5')).toBe(true)
  expect(isLocalOrPrivateHost('example.com')).toBe(false)
})

test('a real 16-bit FLAC is accepted with an honest badge', async () => {
  const { result } = await fetchTrack('REAL16')
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.file.endsWith('.flac')).toBe(true)
  const verdict = await verifyAudio(result.file, ffmpeg, 6000, 3000)
  expect(verdict.ok).toBe(true)
  if (!verdict.ok) return
  expect(verdict.info).toMatchObject({ codec: 'flac', lossless: true, bits: 16, rate: 44100 })
  expect(verdict.info.fake).toBeFalsy()
  expect(verdict.info.badge).toBe('FLAC 16/44.1')
  // the key went out as a Bearer token
  expect(seen.some((s) => s.url.startsWith('/v1/track') && s.auth === 'Bearer secret')).toBe(true)
})

test('a real 24-bit / 96 kHz FLAC is accepted as Hi-Res', async () => {
  const { result } = await fetchTrack('REAL24')
  expect(result.ok).toBe(true)
  if (!result.ok) return
  const verdict = await verifyAudio(result.file, ffmpeg, 6000, 3000)
  expect(verdict.ok && verdict.info).toMatchObject({ lossless: true, bits: 24, rate: 96000 })
  expect(verdict.ok && verdict.info.badge).toBe('FLAC 24/96')
})

test('the ladder falls from Hi-Res to lossless when Hi-Res is a 404', async () => {
  seen.length = 0
  const { result } = await fetchTrack('LADDER')
  expect(result.ok).toBe(true)
  const qualities = seen.map((s) => new URL(s.url, 'http://x').searchParams.get('quality'))
  expect(qualities).toEqual(['hires', 'lossless'])
})

test('a band-limited "FLAC" is flagged: lossy source, not lossless', async () => {
  const { result } = await fetchTrack('FAKE')
  expect(result.ok).toBe(true)
  if (!result.ok) return
  const verdict = await verifyAudio(result.file, ffmpeg, 6000, 3000)
  expect(verdict.ok).toBe(true)
  if (!verdict.ok) return
  expect(verdict.info.fake).toBe(true)
  expect(verdict.info.lossless).toBe(false)
  expect(verdict.info.badge).toBe('FLAC')
})

test('a 30 s preview is rejected by the duration check', async () => {
  const { result } = await fetchTrack('PREVIEW', { durationMs: 200_000 })
  expect(result.ok).toBe(true)
  if (!result.ok) return
  const verdict = await verifyAudio(result.file, ffmpeg, 200_000, 3000)
  expect(verdict).toEqual({ ok: false, reason: 'duration' })
})

test('HTML with status 200 is rejected, labelled text or labelled audio', async () => {
  for (const isrc of ['HTML', 'HTMLAUDIO']) {
    const { result } = await fetchTrack(isrc)
    expect(result, isrc).toEqual({ ok: false, kind: 'unavailable' })
  }
})

test('a redirect to another host is refused and the other host is never called', async () => {
  otherHits = 0
  const { result } = await fetchTrack('CROSS')
  expect(result).toEqual({ ok: false, kind: 'unavailable' })
  expect(otherHits).toBe(0)
})

test('a redirect within the same origin is followed', async () => {
  const { result } = await fetchTrack('SAME')
  expect(result.ok).toBe(true)
})

test('401 is fatal with a hint; 404 is no-match; 503 is transient; a huge body is refused', async () => {
  expect(await fetchTrack('REAL16', { key: 'wrong' }).then((r) => r.result)).toEqual({
    ok: false,
    kind: 'fatal',
    message: 'Check the server key'
  })
  expect((await fetchTrack('NOPE')).result).toEqual({ ok: false, kind: 'no-match' })
  expect((await fetchTrack('BUSY')).result).toMatchObject({ ok: false, kind: 'transient' })
  expect((await fetchTrack('HUGE')).result).toEqual({ ok: false, kind: 'unavailable' })
})

test('nothing is written for a track with no ISRC and no id, and http to a public host is refused', async () => {
  const tmpDir = await mkdtemp(join(root, 'tmp-'))
  const provider = createServerProvider({
    baseUrl: () => 'http://example.com',
    key: async () => undefined,
    fetch: () => Promise.reject(new Error('must not be called'))
  })
  expect(await provider.available()).toBe(false)
  const ctx = {
    track: { ...track('X'), id: '', isrc: undefined },
    state: { i: 0, s: 'queued' },
    container: 'auto',
    tmpDir,
    signal: new AbortController().signal,
    onPhase: () => {},
    onProgress: () => {}
  } as unknown as ProviderContext
  const open = createServerProvider({
    baseUrl: () => base,
    key: async () => undefined,
    fetch: () => Promise.reject(new Error('must not be called'))
  })
  expect(await open.fetch(ctx)).toEqual({ ok: false, kind: 'no-match' })
  await mkdir(tmpDir, { recursive: true })
  expect(await readdir(tmpDir)).toEqual([])
})

test('the connection test reads /v1/health', async () => {
  const good = await testServer({ fetch: (u, i) => fetch(u, i), baseUrl: base, key: 'secret' })
  expect(good).toMatchObject({ ok: true, name: 'My FLAC box', qualities: ['hires', 'lossless'] })
  const noKey = await testServer({ fetch: (u, i) => fetch(u, i), baseUrl: base, key: 'nope' })
  expect(noKey).toMatchObject({ ok: false, problem: 'key' })
  const badUrl = await testServer({ fetch: (u, i) => fetch(u, i), baseUrl: 'http://example.com' })
  expect(badUrl).toMatchObject({ ok: false, problem: 'url' })
  const down = await testServer({ fetch: (u, i) => fetch(u, i), baseUrl: 'http://127.0.0.1:1' })
  expect(down).toMatchObject({ ok: false, problem: 'network' })
})
