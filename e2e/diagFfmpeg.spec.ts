import { execFile, execFileSync } from 'node:child_process'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@playwright/test'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shipped: string = require('ffmpeg-static')
const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) =>
    execFile(file, args, { timeout: 30_000, maxBuffer: 1 << 24 }, (error, _out, err) => {
      const e = error as (Error & { code?: unknown; signal?: unknown }) | null
      resolve(`code=${e?.code ?? 0} signal=${e?.signal ?? ''} last=${err.trim().split('\n').pop()?.slice(0, 110)}`)
    })
  )
test('diag ffmpeg', async () => {
  test.skip(process.platform !== 'linux')
  test.setTimeout(240_000)
  const dir = await mkdtemp(join(tmpdir(), 'diag-'))
  const at = (name: string): string => join(dir, name)
  const get = async (name: string, url: string): Promise<string> => {
    await writeFile(at(name), Buffer.from(await (await fetch(url)).arrayBuffer()))
    await chmod(at(name), 0o755)
    return at(name)
  }
  const builds: [string, string][] = [['shipped', shipped]]
  builds.push(['b6.0', await get('ff60', 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64')])
  await get('ytff.tar.xz', 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz')
  execFileSync('tar', ['-xf', at('ytff.tar.xz'), '-C', dir, '--strip-components=2', '--wildcards', '*/bin/ffmpeg'])
  builds.push(['yt-dlp-build', at('ffmpeg')])
  await run(shipped, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', at('a.ts')])
  const i = ['-i', at('a.ts')]
  const out = (n: string): string => at(`o-${n}.mp4`)
  const cases: [string, string[]][] = [
    ['open', i],
    ['encode', ['-y', ...i, out('1')]],
    ['copy', ['-y', ...i, '-c', 'copy', out('2')]],
    ['copy-map', ['-y', ...i, '-map', '0', '-c', 'copy', out('3')]],
    ['copy-dn', ['-y', ...i, '-map', '0', '-dn', '-c', 'copy', out('4')]],
    ['copy-ignore', ['-y', ...i, '-map', '0', '-ignore_unknown', '-c', 'copy', out('5')]],
    ['loglevel-info', ['-y', '-loglevel', 'info', ...i, '-c', 'copy', out('6')]],
    ['loglevel-repeat', ['-y', '-loglevel', 'repeat+info', ...i, '-c', 'copy', out('7')]],
    ['yt-dlp', ['-y', '-loglevel', 'repeat+info', '-i', `file:${at('a.ts')}`, '-map', '0', '-dn', '-ignore_unknown', '-c', 'copy', '-f', 'mp4', '-movflags', '+faststart', `file:${out('8')}`]]
  ]
  for (const [build, file] of builds)
    for (const [name, args] of cases) console.log(`DIAGFF ${build} ${name}: ${await run(file, args)}`)
})
