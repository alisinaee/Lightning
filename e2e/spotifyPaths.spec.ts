import { expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  assertInside,
  collectionFolderName,
  fitWindowsPath,
  jobDir,
  sanitizePart,
  trackFileName
} from '../src/main/spotify/paths'
import { createSpotifyOptionsStore, type SpotifyCrypto } from '../src/main/spotify/options'
import { createLibrary } from '../src/main/spotify/library'
import { DEFAULT_SPOTIFY_OPTIONS, type SpotifyTrackMeta } from '../src/shared/spotify'

// Node-only: the path, options and library modules take no Electron import, so nothing here
// launches an app or a window.

const byteLength = (text: string): number => new TextEncoder().encode(text).length

const meta = (overrides: Partial<SpotifyTrackMeta> = {}): SpotifyTrackMeta => ({
  id: '4uLU6hMCjMI75M1A2tKUQC',
  title: 'Title',
  artists: ['Artist'],
  album: 'Album',
  durationMs: 180_000,
  ...overrides
})

// A stand-in for safeStorage: reversible, and the bytes do not show the plain text (base64), so
// the tests can check that a secret never appears in the file.
const fakeCrypto = (available = true): SpotifyCrypto => ({
  isEncryptionAvailable: () => available,
  encryptString: (text) => Buffer.from(Buffer.from(text, 'utf-8').toString('base64'), 'utf-8'),
  decryptString: (bytes) => Buffer.from(bytes.toString('utf-8'), 'base64').toString('utf-8')
})

let roots: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spotify-paths-'))
  roots.push(dir)
  return dir
}

test.afterAll(async () => {
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })))
  roots = []
})

test.describe('sanitizePart', () => {
  test('reserved device names get a trailing underscore', () => {
    expect(sanitizePart('CON')).toBe('CON_')
    expect(sanitizePart('nul')).toBe('nul_')
    expect(sanitizePart('COM1')).toBe('COM1_')
    expect(sanitizePart('LPT9.txt')).toBe('LPT9_.txt')
    expect(sanitizePart('CON.')).toBe('CON_')
  })

  test('names that only start with a reserved word are left alone', () => {
    expect(sanitizePart('CONSOLE')).toBe('CONSOLE')
    expect(sanitizePart('COM10')).toBe('COM10')
  })

  test('illegal characters become spaces and runs of spaces collapse', () => {
    expect(sanitizePart('a/b\\c:d*e?f"g<h>i|j')).toBe('a b c d e f g h i j')
    expect(sanitizePart('a\u0001b\tc\u007fd')).toBe('a b c d')
  })

  test('trailing dots and spaces are removed', () => {
    expect(sanitizePart('Song... ')).toBe('Song')
    expect(sanitizePart('Mr. ')).toBe('Mr')
  })

  test('an empty or all-dot name becomes Untitled', () => {
    expect(sanitizePart('   ')).toBe('Untitled')
    expect(sanitizePart('...')).toBe('Untitled')
    expect(sanitizePart('')).toBe('Untitled')
  })
})

test.describe('trackFileName', () => {
  test('a 200-character Persian title fits 255 bytes, temp name included', () => {
    const title = 'ب'.repeat(200)
    const name = trackFileName(
      '{artist} - {title}',
      meta({ title, artists: ['آرتیست'] }),
      1,
      10,
      false,
      'mp3'
    )
    expect(name.endsWith('.mp3')).toBe(true)
    expect(name).not.toContain('�')
    expect(byteLength(name)).toBeLessThanOrEqual(255)
    expect(byteLength(name) + byteLength(' (9999).lightning-tmp')).toBeLessThanOrEqual(255)
  })

  test('a title with an early dot is shortened, not refused', () => {
    const title = `St. Louis ${'x'.repeat(260)}`
    const name = trackFileName('{title}', meta({ title }), 1, 1, false, '.opus')
    expect(name.endsWith('.opus')).toBe(true)
    expect(byteLength(name) + byteLength(' (9999).lightning-tmp')).toBeLessThanOrEqual(255)
  })

  test('the number is padded to the width of the total', () => {
    expect(trackFileName('{n} - {artist} - {title}', meta(), 7, 120, false, 'mp3')).toBe(
      '007 - Artist - Title.mp3'
    )
    expect(trackFileName('{n} - {artist} - {title}', meta(), 3, 9, false, 'mp3')).toBe(
      '3 - Artist - Title.mp3'
    )
    expect(trackFileName('{n} - {artist} - {title}', meta(), 42, 5000, false, 'mp3')).toBe(
      '0042 - Artist - Title.mp3'
    )
  })

  test('a multi-disc album reads disc-number', () => {
    expect(
      trackFileName('{n} - {artist} - {title}', meta({ discNumber: 2 }), 3, 12, true, 'flac')
    ).toBe('2-03 - Artist - Title.flac')
    expect(
      trackFileName('{n} - {artist} - {title}', meta({ discNumber: 1 }), 3, 12, true, 'flac')
    ).toBe('1-03 - Artist - Title.flac')
  })

  test('the title pattern and a missing artist', () => {
    expect(trackFileName('{title}', meta({ title: 'Hello' }), 1, 1, false, 'mp3')).toBe('Hello.mp3')
    expect(trackFileName('{artist} - {title}', meta({ artists: [] }), 1, 1, false, 'mp3')).toBe(
      'Unknown Artist - Title.mp3'
    )
  })

  test('illegal characters in the title are replaced, and the extension may come with or without its dot', () => {
    expect(trackFileName('{artist} - {title}', meta({ title: 'AC/DC' }), 1, 1, false, 'mp3')).toBe(
      'Artist - AC DC.mp3'
    )
    expect(trackFileName('{title}', meta({ title: 'A' }), 1, 1, false, '.opus')).toBe('A.opus')
  })

  test('a value that contains a placeholder is not substituted again', () => {
    expect(
      trackFileName(
        '{artist} - {title}',
        meta({ artists: ['{title}'], title: 'T' }),
        1,
        1,
        false,
        'mp3'
      )
    ).toBe('{title} - T.mp3')
  })
})

test.describe('folders and paths', () => {
  test('a collection folder name is safe', () => {
    expect(collectionFolderName('Live: 2020/21')).toBe('Live 2020 21')
    expect(collectionFolderName('CON')).toBe('CON_')
  })

  test('jobDir goes straight into the base for a single track or when folders are off', () => {
    expect(jobDir('/music', 'Album', true, true)).toBe('/music')
    expect(jobDir('/music', 'Album', false, false)).toBe('/music')
    expect(jobDir('/music', 'Album', true, false)).toBe(join('/music', 'Album'))
  })

  test('fitWindowsPath keeps the full path at or under 250 characters', () => {
    const dir = join('/x', 'a'.repeat(200))
    const name = `${'ب'.repeat(100)}.mp3`
    const full = fitWindowsPath(dir, name)
    expect(full.length).toBeLessThanOrEqual(250)
    expect(full.startsWith(`${dir}${sep}`)).toBe(true)
    expect(full.endsWith('.mp3')).toBe(true)
    expect(full).not.toContain('�')
  })

  test('fitWindowsPath leaves a short path alone', () => {
    expect(fitWindowsPath('/x', 'a.mp3')).toBe(join('/x', 'a.mp3'))
  })

  test('fitWindowsPath refuses when the folder leaves no room for a name', () => {
    expect(() => fitWindowsPath(`/x/${'a'.repeat(260)}`, 'name.mp3')).toThrow()
  })

  test('assertInside throws for a path that leaves the folder', () => {
    expect(() => assertInside('/x/job', '../x')).toThrow()
    expect(() => assertInside('/x/job', '../../etc/passwd')).toThrow()
    expect(() => assertInside('/x/job', '/etc/passwd')).toThrow()
    expect(() => assertInside('/x/job', '')).toThrow()
  })

  test('assertInside accepts a file inside the folder', () => {
    expect(() => assertInside('/x/job', 'a/b.mp3')).not.toThrow()
    expect(() => assertInside('/x/job', '../job/a.mp3')).not.toThrow()
    expect(() => assertInside('/x/job', '..foo.mp3')).not.toThrow()
  })
})

test.describe('options store', () => {
  test('defaults on first run, and no secret is shown', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    const options = await store.load()
    expect(options).toEqual(DEFAULT_SPOTIFY_OPTIONS)
  })

  test('a save round-trips through a fresh store, and invalid values fall back', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    const saved = await store.save({
      folder: '/Music/Spotify',
      container: 'mp3',
      mp3Bitrate: 192,
      concurrency: 9 as never,
      spotifyApp: { clientId: 'abc123', hasSecret: true },
      server: { baseUrl: 'javascript:alert(1)', hasSecret: false }
    })
    expect(saved.folder).toBe('/Music/Spotify')
    expect(saved.container).toBe('mp3')
    expect(saved.mp3Bitrate).toBe(192)
    expect(saved.concurrency).toBe(4)
    expect(saved.spotifyApp).toEqual({ clientId: 'abc123', hasSecret: false })
    expect(saved.server.baseUrl).toBe('')

    const reloaded = await createSpotifyOptionsStore(dir, fakeCrypto()).load()
    expect(reloaded).toEqual(saved)
  })

  test('unknown enum values, bad provider slots and bad types fall back to defaults', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    const bad = {
      namePattern: 'nope',
      lyrics: 'loud',
      dedupe: 'maybe',
      embedCover: 'yes',
      providerOrder: [
        { id: 'bogus', enabled: true },
        { id: 'tool', enabled: 'x' }
      ],
      tool: { path: '/bin/x', args: ['ok', 3, '\0bad'] }
    } as unknown as Parameters<typeof store.save>[0]
    const options = await store.save(bad)
    expect(options.namePattern).toBe(DEFAULT_SPOTIFY_OPTIONS.namePattern)
    expect(options.lyrics).toBe(DEFAULT_SPOTIFY_OPTIONS.lyrics)
    expect(options.dedupe).toBe(DEFAULT_SPOTIFY_OPTIONS.dedupe)
    expect(options.embedCover).toBe(DEFAULT_SPOTIFY_OPTIONS.embedCover)
    expect(options.providerOrder.map((slot) => slot.id)).toEqual([
      'youtube',
      'soundcloud',
      'server',
      'tool',
      'library'
    ])
    expect(options.tool).toMatchObject({ path: '/bin/x', args: ['ok'] })
  })

  test('secrets are stored encrypted, hidden from load(), and readable by getSecret()', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    await store.setSecret('spotifyApp', 'super-secret-value')
    const options = await store.load()
    expect(options.spotifyApp.hasSecret).toBe(true)
    expect(JSON.stringify(options)).not.toContain('super-secret-value')
    expect(await store.getSecret('spotifyApp')).toBe('super-secret-value')
    expect(await store.getSecret('server')).toBeUndefined()

    const onDisk = await readFile(join(dir, 'secrets.bin'), 'utf-8')
    expect(onDisk).not.toContain('super-secret-value')
    const optionsOnDisk = await readFile(join(dir, 'options.json'), 'utf-8').catch(() => '')
    expect(optionsOnDisk).not.toContain('super-secret-value')
  })

  test('clearing a secret sets hasSecret back to false', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    await store.setSecret('server', 'token')
    await store.setSecret('server', null)
    expect((await store.load()).server.hasSecret).toBe(false)
    expect(await store.getSecret('server')).toBeUndefined()
  })

  test('a secret is refused when encryption is unavailable', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto(false))
    await expect(store.setSecret('spotifyApp', 'x')).rejects.toThrow(/not available/)
    expect((await store.load()).spotifyApp.hasSecret).toBe(false)
  })

  test('loading and saving the options never asks the keychain (a macOS prompt would stop startup)', async () => {
    const dir = await tempDir()
    const real = fakeCrypto()
    let asked = 0
    const counting = {
      isEncryptionAvailable: () => (asked++, real.isEncryptionAvailable()),
      encryptString: (text: string) => (asked++, real.encryptString(text)),
      decryptString: (bytes: Buffer) => (asked++, real.decryptString(bytes))
    }
    // No secrets saved: nothing at all.
    const store = createSpotifyOptionsStore(dir, counting)
    await store.load()
    await store.save({ lyrics: 'off' })
    expect(asked).toBe(0)

    // A saved secret: load() still only says it is there; getSecret() is what decrypts.
    await store.setSecret('spotifyApp', 'value')
    asked = 0
    const again = createSpotifyOptionsStore(dir, counting)
    expect((await again.load()).spotifyApp.hasSecret).toBe(true)
    expect((await again.load()).server.hasSecret).toBe(false)
    expect(asked).toBe(0)
    expect(await again.getSecret('spotifyApp')).toBe('value')
    expect(asked).toBeGreaterThan(0)
  })

  test('an install from before the names file reads its secrets once to write it', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    await store.setSecret('server', 'token')
    await rm(join(dir, 'secrets.names.json'))
    expect((await store.load()).server.hasSecret).toBe(true)
    expect(JSON.parse(await readFile(join(dir, 'secrets.names.json'), 'utf-8'))).toEqual(['server'])
  })

  test('a hasSecret field in a patch is ignored', async () => {
    const dir = await tempDir()
    const store = createSpotifyOptionsStore(dir, fakeCrypto())
    const saved = await store.save({ spotifyApp: { clientId: 'id', hasSecret: true } })
    expect(saved.spotifyApp.hasSecret).toBe(false)
  })
})

test.describe('library', () => {
  test('record, lookup and a save that survives a reload', async () => {
    const dir = await tempDir()
    const file = join(dir, 'library.json')
    const library = createLibrary(file)
    await library.load()
    library.record('track-1', '/music/a.mp3')
    expect(library.lookup('track-1')).toBe('/music/a.mp3')
    expect(library.lookup('missing')).toBeUndefined()

    await library.flush()
    const reloaded = createLibrary(file)
    await reloaded.load()
    expect(reloaded.lookup('track-1')).toBe('/music/a.mp3')
  })

  test('the save is debounced: nothing is written right away, then it is', async () => {
    const dir = await tempDir()
    const file = join(dir, 'library.json')
    const library = createLibrary(file)
    await library.load()
    library.record('track-2', '/music/b.mp3')
    await expect
      .poll(async () => readFile(file, 'utf-8').catch(() => ''), { timeout: 5000 })
      .toContain('track-2')
  })

  test('prune drops entries whose file is gone and keeps the others', async () => {
    const dir = await tempDir()
    const kept = join(dir, 'kept.mp3')
    await writeFile(kept, 'audio')
    const library = createLibrary(join(dir, 'library.json'))
    await library.load()
    library.record('kept', kept)
    library.record('gone', join(dir, 'gone.mp3'))

    expect(await library.prune()).toBe(1)
    expect(library.lookup('gone')).toBeUndefined()
    expect(library.lookup('kept')).toBe(kept)
    await library.flush()
    expect(await readFile(join(dir, 'library.json'), 'utf-8')).not.toContain('gone')
  })
})
