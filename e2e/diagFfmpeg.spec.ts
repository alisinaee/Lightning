import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@playwright/test'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ffmpeg: string = require('ffmpeg-static')
const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) =>
    execFile(file, args, { timeout: 40_000, maxBuffer: 1 << 24 }, (error, out, err) => {
      const e = error as (Error & { code?: unknown; signal?: unknown }) | null
      resolve(`code=${e?.code ?? 0} signal=${e?.signal ?? ''}\n${(out + err).slice(-3500)}`)
    })
  )
test('diag ffmpeg', async () => {
  test.setTimeout(150_000)
  const dir = await mkdtemp(join(tmpdir(), 'diag-'))
  const at = (name: string): string => join(dir, name)
  const say = (name: string, text: string): void =>
    console.log(text.split('\n').map((line) => `DIAGFF ${name}: ${line}`).join('\n'))
  say('make', await run(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', '-hls_segment_filename', at('seg%d.ts'), at('index.m3u8')]))
  const server = createServer((req, res) => {
    readFile(at((req.url ?? '/x').slice(1).split('?')[0])).then((data) => res.end(data), () => res.writeHead(404).end())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const ytdlp = join(__dirname, '..', 'vendor', 'yt-dlp', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  say('yt-dlp', await run(ytdlp, ['-v', '--ffmpeg-location', ffmpeg, '--merge-output-format', 'mp4', '-o', at('out.%(ext)s'), `${base}/index.m3u8`]))
  for (const [name, extra] of [['plain', []], ['adts', ['-bsf:a', 'aac_adtstoasc']], ['fast', ['-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart']]] as [string, string[]][])
    say(name, await run(ffmpeg, ['-y', '-loglevel', 'repeat+info', '-i', `file:${at('seg0.ts')}`, '-map', '0', '-dn', '-ignore_unknown', '-c', 'copy', '-f', 'mp4', ...extra, `file:${at(name + '.mp4')}`]))
  server.close()
})
