import { EventEmitter, once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { expect, test } from '@playwright/test'
import {
  createSoundcloudProvider,
  soundcloudQueries,
  type SoundcloudProviderDeps
} from '../src/main/spotify/providers/soundcloud'
import type { ProviderContext } from '../src/main/spotify/providers/types'
import type { SpotifyTrackMeta, SpotifyTrackState } from '../src/shared/spotify'
import { createSpotifyOptionsStore } from '../src/main/spotify/options'

// The SoundCloud provider with yt-dlp replaced by fakes: `run` answers the search, `spawn` plays a
// download. Node only, no Electron.

const track: SpotifyTrackMeta = {
  id: 'sp1',
  title: 'Khooneye Man',
  artists: ['Koorosh', 'Arta'],
  album: 'Album',
  durationMs: 226_000
}

const url = (n: number): string => `https://api.soundcloud.com/tracks/soundcloud%3Atracks%3A${n}`

const entry = (n: number, title: string, uploader: string, duration: number): object => ({
  id: String(n),
  title,
  uploader,
  duration,
  url: url(n),
  ie_key: 'Soundcloud'
})

const search = (...entries: object[]): { code: number; stdout: string; stderr: string } => ({
  code: 0,
  stdout: JSON.stringify({ _type: 'playlist', entries }),
  stderr: ''
})

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

interface DownloadScript {
  stderr?: string
  code?: number
  ext?: string
  error?: NodeJS.ErrnoException
}

function makeHarness(
  answers: Array<ReturnType<typeof search> | Error>,
  download: DownloadScript = { code: 0, ext: 'mp3' }
): {
  deps: SoundcloudProviderDeps
  runCalls: string[][]
  spawnCalls: string[][]
  dir: string
  ctx: (state?: SpotifyTrackState) => ProviderContext
  phases: string[]
} {
  const dir = mkdtempSync(join(tmpdir(), 'lightning-sc-provider-'))
  const runCalls: string[][] = []
  const spawnCalls: string[][] = []
  const phases: string[] = []
  const controller = new AbortController()
  const deps: SoundcloudProviderDeps = {
    run: async (args) => {
      runCalls.push(args)
      const next = answers[Math.min(runCalls.length - 1, answers.length - 1)]
      if (next instanceof Error) throw next
      return next
    },
    spawn: (args) => {
      spawnCalls.push(args)
      const child = new FakeChild()
      setImmediate(() => {
        if (download.error) {
          child.emit('error', download.error)
          return
        }
        child.stdout.write(
          `download:${JSON.stringify({ downloaded_bytes: 50, total_bytes: 100, speed: 10 })}\n`
        )
        if (download.stderr) child.stderr.write(download.stderr)
        child.stdout.end()
        child.stderr.end()
        void Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')]).then(() => {
          if (download.code === 0 && download.ext) {
            const out = args[args.indexOf('-o') + 1]
            writeFileSync(join(dirname(out), `a.${download.ext}`), 'audio')
          }
          child.emit('close', download.code ?? 0)
        })
      })
      return child as unknown as ChildProcess
    },
    baseArgs: async () => ['--proxy', 'http://127.0.0.1:1'],
    strictness: () => 'normal',
    available: async () => true
  }
  return {
    deps,
    runCalls,
    spawnCalls,
    dir,
    phases,
    ctx: (state = { i: 0, s: 'queued' }) => ({
      track,
      state,
      container: 'auto',
      tmpDir: dir,
      signal: controller.signal,
      onPhase: (phase) => phases.push(phase),
      onProgress: () => {}
    })
  }
}

test.describe('SoundCloud provider', () => {
  test('searches scsearch10 with the first artist and the core title, picks, downloads bestaudio', async () => {
    const h = makeHarness([
      search(
        entry(1, 'Arta x Mani x Koorosh - Khooneye Man (Maometto Remix)', 'MAOMETTO', 266),
        entry(2, 'Khooneye Man (feat. Arta)', 'Koorosh', 226.16)
      )
    ])
    const provider = createSoundcloudProvider(h.deps)
    expect(provider.id).toBe('soundcloud')
    const result = await provider.fetch(h.ctx())
    expect(result).toMatchObject({ ok: true })
    expect(result.ok && result.file).toMatch(/a\.mp3$/)

    expect(h.runCalls).toHaveLength(1)
    expect(h.runCalls[0]).toEqual([
      '--flat-playlist',
      '-J',
      '--proxy',
      'http://127.0.0.1:1',
      '--',
      'scsearch10:Koorosh Khooneye Man'
    ])
    // The uploader named like an artist counts as the artist's channel; the remix is not picked.
    expect(h.spawnCalls).toHaveLength(1)
    const args = h.spawnCalls[0]
    expect(args.slice(0, 2)).toEqual(['-f', 'bestaudio'])
    expect(args[args.length - 1]).toBe(url(2))
    expect(args).not.toContain('--cookies')
    expect(h.phases).toEqual(['searching', 'downloading'])
  })

  test('tries every artist next when the first search finds nothing acceptable', async () => {
    const h = makeHarness([
      search(entry(1, 'Something Else', 'Someone', 100)),
      search(entry(2, 'Koorosh x Arta - Khooneye Man', 'Koorosh and Arta', 226))
    ])
    const result = await createSoundcloudProvider(h.deps).fetch(h.ctx())
    expect(result.ok).toBe(true)
    expect(h.runCalls.map((c) => c[c.length - 1])).toEqual([
      'scsearch10:Koorosh Khooneye Man',
      'scsearch10:Koorosh Arta Khooneye Man'
    ])
    expect(h.spawnCalls[0][h.spawnCalls[0].length - 1]).toBe(url(2))
  })

  test('nothing accepted: no-match with no download; a 30 s preview-length entry is rejected', async () => {
    const logs: string[] = []
    const h = makeHarness([search(entry(1, 'Khooneye Man (feat. Arta)', 'Koorosh', 30))])
    h.deps.log = (_level, message, data) => logs.push(`${message} ${JSON.stringify(data)}`)
    const result = await createSoundcloudProvider(h.deps).fetch(h.ctx())
    expect(result).toEqual({ ok: false, kind: 'no-match' })
    expect(h.spawnCalls).toHaveLength(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('Δ196s rejected')
  })

  test('ignores state.match, which holds a YouTube video id', async () => {
    const h = makeHarness([search(entry(2, 'Khooneye Man (feat. Arta)', 'Koorosh', 226))])
    const state: SpotifyTrackState = { i: 0, s: 'queued', match: 'abcdefghijk' }
    await createSoundcloudProvider(h.deps).fetch(h.ctx(state))
    expect(h.runCalls).toHaveLength(1)
    expect(h.spawnCalls[0].join(' ')).not.toContain('abcdefghijk')
  })

  test('a retry after a failed download does not search again', async () => {
    const h = makeHarness([search(entry(2, 'Khooneye Man (feat. Arta)', 'Koorosh', 226))], {
      code: 1,
      stderr: 'ERROR: Unable to download webpage: connection reset'
    })
    const provider = createSoundcloudProvider(h.deps)
    const first = await provider.fetch(h.ctx())
    expect(first).toMatchObject({ ok: false, kind: 'transient' })
    await provider.fetch(h.ctx())
    expect(h.runCalls).toHaveLength(1)
    expect(h.spawnCalls).toHaveLength(2)
  })

  test('errors: network is transient, a missing binary holds the engine, a 404 is no-match, no sign-in hold', async () => {
    const missing = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' })
    const hMissing = makeHarness([missing])
    expect(await createSoundcloudProvider(hMissing.deps).fetch(hMissing.ctx())).toMatchObject({
      ok: false,
      kind: 'hold',
      hold: 'engine'
    })

    const hNet = makeHarness([
      { code: 1, stdout: '', stderr: 'ERROR: Unable to download JSON: timed out' }
    ])
    expect(await createSoundcloudProvider(hNet.deps).fetch(hNet.ctx())).toMatchObject({
      ok: false,
      kind: 'transient'
    })

    const hSignIn = makeHarness([
      { code: 1, stdout: '', stderr: 'ERROR: Sign in to confirm you’re not a bot' }
    ])
    expect(await createSoundcloudProvider(hSignIn.deps).fetch(hSignIn.ctx())).toMatchObject({
      ok: false,
      kind: 'transient'
    })

    const hGone = makeHarness([search(entry(2, 'Khooneye Man (feat. Arta)', 'Koorosh', 226))], {
      code: 1,
      stderr: 'ERROR: [soundcloud] 2: Unable to download JSON metadata: HTTP Error 404: Not Found'
    })
    expect(await createSoundcloudProvider(hGone.deps).fetch(hGone.ctx())).toEqual({
      ok: false,
      kind: 'no-match'
    })

    const hSpawn = makeHarness([search(entry(2, 'Khooneye Man (feat. Arta)', 'Koorosh', 226))], {
      error: missing
    })
    expect(await createSoundcloudProvider(hSpawn.deps).fetch(hSpawn.ctx())).toMatchObject({
      ok: false,
      kind: 'hold',
      hold: 'engine'
    })
  })

  test('queries: one when the first artist is the only one', () => {
    expect(
      soundcloudQueries({ ...track, artists: ['Naaji'], title: 'тоска (Remastered)' })
    ).toEqual(['Naaji тоска'])
    expect(soundcloudQueries(track)).toEqual(['Koorosh Khooneye Man', 'Koorosh Arta Khooneye Man'])
  })
})

test.describe('provider order option', () => {
  const crypto = {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  }

  test('the default is YouTube on, SoundCloud on, server, tool and library off', async () => {
    const store = createSpotifyOptionsStore(
      mkdtempSync(join(tmpdir(), 'lightning-sc-opt-')),
      crypto
    )
    expect((await store.load()).providerOrder).toEqual([
      { id: 'youtube', enabled: true },
      { id: 'soundcloud', enabled: true },
      { id: 'server', enabled: false },
      { id: 'tool', enabled: false },
      { id: 'library', enabled: false }
    ])
  })

  test('saved options without SoundCloud get it, enabled, after YouTube', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lightning-sc-opt-'))
    writeFileSync(
      join(dir, 'options.json'),
      JSON.stringify({
        providerOrder: [
          { id: 'youtube', enabled: true },
          { id: 'server', enabled: true },
          { id: 'tool', enabled: false }
        ]
      })
    )
    const store = createSpotifyOptionsStore(dir, crypto)
    expect((await store.load()).providerOrder).toEqual([
      { id: 'youtube', enabled: true },
      { id: 'soundcloud', enabled: true },
      { id: 'server', enabled: true },
      { id: 'tool', enabled: false },
      { id: 'library', enabled: false }
    ])
  })

  test('a saved order that lists SoundCloud first and off is kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lightning-sc-opt-'))
    writeFileSync(
      join(dir, 'options.json'),
      JSON.stringify({
        providerOrder: [
          { id: 'soundcloud', enabled: false },
          { id: 'youtube', enabled: true }
        ]
      })
    )
    const store = createSpotifyOptionsStore(dir, crypto)
    expect((await store.load()).providerOrder.map((s) => `${s.id}:${s.enabled}`)).toEqual([
      'soundcloud:false',
      'youtube:true',
      'server:false',
      'tool:false',
      'library:false'
    ])
  })
})
