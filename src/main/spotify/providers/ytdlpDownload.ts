// Running one yt-dlp download for a provider: progress lines, cancelling, and the finished file.
// Shared by the YouTube and SoundCloud providers. Pure Node.

import type { ChildProcess } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderContext, ProviderResult } from './types'

export const cancelled = (): ProviderResult => ({
  ok: false,
  kind: 'transient',
  message: 'Cancelled'
})

/** The finished download: the a.* file, skipping yt-dlp's partial and temporary files. */
export async function outputFile(dir: string): Promise<string | undefined> {
  try {
    const names = await readdir(dir)
    const name = names.find((n) => /^a\./.test(n) && !/\.(part|ytdl|temp)$/.test(n))
    return name ? join(dir, name) : undefined
  } catch {
    return undefined
  }
}

export interface DownloadHooks {
  /** Maps a failed run (stderr, or a spawn error) to a provider result. */
  classify: (stderr: string, error?: unknown) => ProviderResult
  /** Returned with a successful result, so the caller can cache it. */
  match?: string
  /** Called when the failure was classified as no-match. */
  onNoMatch?: () => void
}

export function runDownload(
  spawn: (args: string[]) => ChildProcess,
  args: string[],
  ctx: ProviderContext,
  hooks: DownloadHooks
): Promise<ProviderResult> {
  let child: ChildProcess
  try {
    child = spawn(args)
  } catch (error) {
    return Promise.resolve(hooks.classify('', error))
  }

  return new Promise<ProviderResult>((resolve) => {
    let settled = false
    let stderr = ''
    let buffer = ''

    const finish = (result: ProviderResult): void => {
      if (settled) return
      settled = true
      ctx.signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const onAbort = (): void => {
      child.kill('SIGTERM')
      finish(cancelled())
    }

    // yt-dlp prints one JSON object per line from the progress template.
    const handleLine = (raw: string): void => {
      const text = raw.trim().replace(/^download:/, '')
      if (!text.startsWith('{')) return
      let p: Record<string, unknown>
      try {
        p = JSON.parse(text)
      } catch {
        return
      }
      const received = Number(p.downloaded_bytes) || 0
      const total = Number(p.total_bytes ?? p.total_bytes_estimate) || undefined
      const speed = Number(p.speed) || undefined
      ctx.onProgress(received, total, speed)
    }

    if (ctx.signal.aborted) {
      child.kill('SIGTERM')
      finish(cancelled())
      return
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      lines.forEach(handleLine)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => finish(hooks.classify(stderr, error)))
    child.on('close', (code) => {
      if (buffer) handleLine(buffer)
      buffer = ''
      if (settled) return
      if (code === 0) {
        void outputFile(ctx.tmpDir).then((file) => {
          if (file) finish({ ok: true, file, match: hooks.match })
          else
            finish({
              ok: false,
              kind: 'transient',
              message: 'yt-dlp finished without a file'
            })
        })
        return
      }
      const result = hooks.classify(stderr)
      if (result.ok === false && result.kind === 'no-match') hooks.onNoMatch?.()
      finish(result)
    })
  })
}
