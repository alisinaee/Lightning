import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { expect, test } from '@playwright/test'
import {
  createYoutubeProvider,
  type YoutubeProviderDeps
} from '../src/main/spotify/providers/youtube'
import type { ProviderContext } from '../src/main/spotify/providers/types'
import type { SpotifyTrackMeta, SpotifyTrackState } from '../src/shared/spotify'

// The YouTube provider with yt-dlp replaced by fakes: `run` answers the search, `spawn` plays a
// download. Node only, no Electron.

const track: SpotifyTrackMeta = {
  id: 'sp1',
  title: 'Song',
  artists: ['Artist'],
  album: 'Album',
  durationMs: 200_000
}

const goodSearch = JSON.stringify({
  entries: [{ id: 'vid123abcde', title: 'Song', channel: 'Artist - Topic', duration: 200 }]
})

const badSearch = JSON.stringify({
  entries: [{ id: 'other000001', title: 'Completely different', channel: 'Nobody', duration: 900 }]
})

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 4242
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

interface DownloadScript {
  /** Progress objects, written one JSON line each, with yt-dlp's "download:" prefix. */
  progress?: Array<Record<string, unknown>>
  stderr?: string
  code?: number
  /** Writes a.<ext> into the output folder when the download succeeds. */
  ext?: string
  /** Emit a spawn error (for example ENOENT) instead of running. */
  error?: NodeJS.ErrnoException
}

interface Harness {
  dir: string
  runCalls: string[][]
  spawnCalls: string[][]
  phases: string[]
  progress: Array<[number, number | undefined, number | undefined]>
  controller: AbortController
  deps: YoutubeProviderDeps
}

const outputArg = (args: string[]): string => args[args.indexOf('-o') + 1]

function makeHarness(
  options: {
    search?: { code: number | null; stdout: string; stderr: string } | Error
    download: DownloadScript
  } = { download: {} }
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'lightning-yt-provider-'))
  const runCalls: string[][] = []
  const spawnCalls: string[][] = []
  const phases: string[] = []
  const progress: Harness['progress'] = []
  const controller = new AbortController()
  const search = options.search ?? { code: 0, stdout: goodSearch, stderr: '' }

  const deps: YoutubeProviderDeps = {
    run: async (args) => {
      runCalls.push(args)
      if (search instanceof Error) throw search
      return search
    },
    spawn: (args) => {
      spawnCalls.push(args)
      const child = new FakeChild()
      const script = options.download
      setImmediate(() => {
        if (script.error) {
          child.emit('error', script.error)
          return
        }
        for (const p of script.progress ?? []) {
          child.stdout.write(`download:${JSON.stringify(p)}\n`)
        }
        if (script.stderr) child.stderr.write(script.stderr)
        child.stdout.end()
        child.stderr.end()
        void Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')]).then(() => {
          if (script.code === 0 && script.ext) {
            writeFileSync(join(dirname(outputArg(args)), `a.${script.ext}`), 'audio')
          }
          child.emit('close', script.code ?? 0)
        })
      })
      return child as unknown as ChildProcess
    },
    baseArgs: async () => ['--js-runtimes', 'node:/usr/bin/node'],
    strictness: () => 'normal',
    available: async () => true
  }

  return { dir, runCalls, spawnCalls, phases, progress, controller, deps }
}

function contextFor(
  h: Harness,
  state: SpotifyTrackState = { i: 0, s: 'queued' },
  container: ProviderContext['container'] = 'auto'
): ProviderContext {
  return {
    track,
    state,
    container,
    tmpDir: h.dir,
    signal: h.controller.signal,
    onPhase: (phase) => h.phases.push(phase),
    onProgress: (received, total, speed) => h.progress.push([received, total, speed])
  }
}

test.describe('spotify youtube provider (node)', () => {
  const dirs: string[] = []
  test.afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('search, download, progress, then the file', async () => {
    const h = makeHarness({
      download: {
        ext: 'webm',
        code: 0,
        progress: [
          { status: 'downloading', downloaded_bytes: 100, total_bytes: 1000, speed: 5000 },
          { status: 'downloading', downloaded_bytes: 1000, total_bytes: 1000, speed: 6000 }
        ]
      }
    })
    dirs.push(h.dir)
    const provider = createYoutubeProvider(h.deps)
    const result = await provider.fetch(contextFor(h))

    expect(result).toEqual({ ok: true, file: join(h.dir, 'a.webm'), match: 'vid123abcde' })
    expect(h.runCalls).toHaveLength(1)
    expect(h.runCalls[0]).toContain('--flat-playlist')
    expect(h.runCalls[0].at(-1)).toContain('music.youtube.com/search')
    expect(h.spawnCalls).toHaveLength(1)
    const args = h.spawnCalls[0]
    expect(args).toContain('--no-playlist')
    expect(args).toContain('--newline')
    expect(args).toContain('download:%(progress)j')
    expect(args[args.indexOf('-f') + 1]).toBe('251/250/bestaudio')
    expect(args.at(-1)).toBe('https://music.youtube.com/watch?v=vid123abcde')
    expect(h.phases).toEqual(['searching', 'downloading'])
    expect(h.progress).toEqual([
      [100, 1000, 5000],
      [1000, 1000, 6000]
    ])
  })

  test('a cached match skips the search and downloads that video', async () => {
    const h = makeHarness({
      download: { ext: 'm4a', code: 0 }
    })
    dirs.push(h.dir)
    const provider = createYoutubeProvider(h.deps)
    const result = await provider.fetch(
      contextFor(h, { i: 0, s: 'queued', match: 'cachedVid01' }, 'm4a')
    )

    expect(result).toEqual({ ok: true, file: join(h.dir, 'a.m4a'), match: 'cachedVid01' })
    expect(h.runCalls).toHaveLength(0)
    expect(h.spawnCalls[0]).toContain('https://music.youtube.com/watch?v=cachedVid01')
    expect(h.spawnCalls[0][h.spawnCalls[0].indexOf('-f') + 1]).toBe('141/140/bestaudio[ext=m4a]')
  })

  test('the format follows the track context: opus and auto are the original', async () => {
    for (const container of ['opus', 'auto'] as const) {
      const h = makeHarness({ download: { ext: 'webm', code: 0 } })
      dirs.push(h.dir)
      await createYoutubeProvider(h.deps).fetch(
        contextFor(h, { i: 0, s: 'queued', match: 'cachedVid01' }, container)
      )
      expect(h.spawnCalls[0][h.spawnCalls[0].indexOf('-f') + 1]).toBe('251/250/bestaudio')
    }
  })

  test('a sign-in error while downloading holds the provider on youtube-signin', async () => {
    const h = makeHarness({
      download: {
        code: 1,
        stderr: 'ERROR: [youtube] vid123abcde: Sign in to confirm you are not a bot.\n'
      }
    })
    dirs.push(h.dir)
    const result = await createYoutubeProvider(h.deps).fetch(contextFor(h))

    expect(result).toMatchObject({ ok: false, kind: 'hold', hold: 'youtube-signin' })
  })

  test('a network error while searching is transient', async () => {
    const h = makeHarness({
      search: {
        code: 1,
        stdout: '',
        stderr: 'ERROR: unable to download webpage: getaddrinfo ENOTFOUND music.youtube.com\n'
      },
      download: {}
    })
    dirs.push(h.dir)
    const result = await createYoutubeProvider(h.deps).fetch(contextFor(h))

    expect(result).toMatchObject({ ok: false, kind: 'transient' })
    expect(h.spawnCalls).toHaveLength(0)
  })

  test('no acceptable candidate is no-match and nothing is downloaded', async () => {
    const h = makeHarness({
      search: { code: 0, stdout: badSearch, stderr: '' },
      download: {}
    })
    dirs.push(h.dir)
    const result = await createYoutubeProvider(h.deps).fetch(contextFor(h))

    expect(result).toEqual({ ok: false, kind: 'no-match' })
    expect(h.spawnCalls).toHaveLength(0)
  })

  test('a missing yt-dlp binary holds the engine', async () => {
    const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' })
    const h = makeHarness({ download: { error: enoent as NodeJS.ErrnoException } })
    dirs.push(h.dir)
    const result = await createYoutubeProvider(h.deps).fetch(contextFor(h))

    expect(result).toMatchObject({ ok: false, kind: 'hold', hold: 'engine' })
  })
})
