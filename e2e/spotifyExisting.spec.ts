import { expect, test } from '@playwright/test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findExisting } from '../src/main/spotify/existing'
import { trackFileName } from '../src/main/spotify/paths'
import type { SpotifyTrackMeta } from '../src/shared/spotify'

// Node only: the duplicate check against a temp folder.

let root: string

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-existing-'))
})
test.afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const tracks: SpotifyTrackMeta[] = Array.from({ length: 6 }, (_, n) => ({
  id: `id${n}`.padEnd(22, 'x'),
  title: `Song ${n}`,
  artists: ['Tester'],
  album: 'A',
  durationMs: 1000
}))
const name = (n: number, ext: string): string =>
  trackFileName('{artist} - {title}', tracks[n], n + 1, tracks.length, false, ext)

test('finds tracks by their expected file name, in any known extension', async () => {
  const dir = join(root, 'folder')
  await mkdir(dir)
  await writeFile(join(dir, name(0, '.opus')), 'x')
  await writeFile(join(dir, name(2, '.m4a')), 'x')
  await writeFile(join(dir, name(3, '.MP3').toLowerCase()), 'x')
  await writeFile(join(dir, name(4, '.txt')), 'x') // not audio
  const found = await findExisting({
    tracks,
    dir,
    namePattern: '{artist} - {title}',
    lookup: () => undefined
  })
  expect(found.inFolder).toEqual([0, 2, 3])
  expect(found.inLibrary).toEqual([])
})

test('a missing folder has nothing in it', async () => {
  const found = await findExisting({
    tracks,
    dir: join(root, 'nope'),
    namePattern: '{artist} - {title}',
    lookup: () => undefined
  })
  expect(found).toEqual({ inLibrary: [], inFolder: [] })
})

test('library hits count only while their file exists; inside the folder they are also in it', async () => {
  const dir = join(root, 'job')
  const other = join(root, 'elsewhere')
  await mkdir(dir)
  await mkdir(other)
  const inside = join(dir, 'renamed by the user.opus')
  const outside = join(other, 'a.opus')
  await writeFile(inside, 'x')
  await writeFile(outside, 'x')
  const library = new Map<string, string>([
    [tracks[1].id, inside],
    [tracks[5].id, outside],
    [tracks[4].id, join(other, 'gone.opus')] // the file is gone
  ])
  const found = await findExisting({
    tracks,
    dir,
    namePattern: '{artist} - {title}',
    lookup: (id) => library.get(id)
  })
  expect(found.inLibrary).toEqual([1, 5])
  expect(found.inFolder).toEqual([1])
})

test('unavailable tracks are ignored and a 5,000 track list is quick', async () => {
  const dir = join(root, 'big')
  await mkdir(dir)
  const many: SpotifyTrackMeta[] = Array.from({ length: 5000 }, (_, n) => ({
    id: '',
    title: `Track ${n}`,
    artists: ['Band'],
    album: 'A',
    durationMs: 1000,
    unavailable: n === 3 ? 'removed' : undefined
  }))
  for (const n of [0, 3, 4999]) {
    await writeFile(
      join(dir, trackFileName('{n} - {artist} - {title}', many[n], n + 1, 5000, false, '.opus')),
      'x'
    )
  }
  const started = Date.now()
  const found = await findExisting({
    tracks: many,
    dir,
    namePattern: '{n} - {artist} - {title}',
    lookup: () => undefined
  })
  expect(found.inFolder).toEqual([0, 4999])
  expect(Date.now() - started).toBeLessThan(2000)
})
