// The "Your tool" provider: an executable the person chose, run with a fixed argument template.
//   args: a JSON array; {spotifyUrl} {isrc} {outDir} {quality} are replaced only when they are a
//   whole element, so quotes and spaces in any other element arrive exactly as written.
// spawn with shell:false, a minimal environment, a 10-minute timeout, and exactly one audio file
// in the output folder, else the track fails. Lightning ships no tool and no preset (D1, D2).
// Pure Node: no Electron import.

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  canonicalSpotifyUrl,
  type SpotifyToolPreset,
  type SpotifyTrackMeta
} from '../../../shared/spotify'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'

export const TOOL_TIMEOUT_MS = 10 * 60 * 1000
const TAIL_BYTES = 4096
const AUDIO_EXTENSIONS = new Set([
  '.flac',
  '.m4a',
  '.mp4',
  '.mp3',
  '.ogg',
  '.opus',
  '.oga',
  '.webm',
  '.wav',
  '.aac',
  '.alac'
])
const PLACEHOLDERS = new Set(['{spotifyUrl}', '{isrc}', '{outDir}', '{quality}'])

export type ToolSpawn = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: false; windowsHide: true }
) => ChildProcess

export interface ToolProviderDeps {
  path: () => string
  args: () => string[]
  /** Extensions (no dot) the tool is expected to write; empty: any audio file. */
  expects: () => string[]
  /** What {quality} stands for. */
  quality: () => 'hires' | 'lossless'
  spawn?: ToolSpawn
  /** Whether the file exists and can be run (default: it is a file). */
  exists?: (path: string) => Promise<boolean>
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  log?: (level: 'info' | 'warn', message: string, data?: unknown) => void
}

/** Only what a tool needs to run; never the app's own variables (tokens, proxies, keys). */
export function minimalEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA'
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const key of keep) if (source[key] !== undefined) env[key] = source[key]
  return env
}

/** The argument list with whole-element placeholders replaced; null when one has no value. */
export function buildToolArgs(
  template: string[],
  values: { spotifyUrl: string; isrc: string; outDir: string; quality: string }
): string[] | null {
  const out: string[] = []
  for (const arg of template) {
    if (!PLACEHOLDERS.has(arg)) {
      out.push(arg)
      continue
    }
    const value = values[arg.slice(1, -1) as keyof typeof values]
    if (!value) return null
    out.push(value)
  }
  return out
}

/** A preset the person brings: `{ name, args, expects }`. Null when it is not usable. */
export function parseToolPreset(data: unknown): SpotifyToolPreset | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const raw = data as Record<string, unknown>
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : ''
  if (!name || !Array.isArray(raw.args) || raw.args.length > 32) return null
  const args = raw.args
  if (
    !args.every((a): a is string => typeof a === 'string' && a.length <= 1000 && !a.includes('\0'))
  ) {
    return null
  }
  const list = typeof raw.expects === 'string' ? raw.expects.split(/[\s,;]+/) : raw.expects
  const expects: string[] = []
  for (const item of Array.isArray(list) ? list : []) {
    const ext = typeof item === 'string' ? item.trim().replace(/^\./, '').toLowerCase() : ''
    if (/^[a-z0-9]{1,8}$/.test(ext) && !expects.includes(ext)) expects.push(ext)
  }
  return { name, args: [...args], expects: expects.slice(0, 8) }
}

async function audioFiles(dir: string, expects: string[]): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const files: string[] = []
  for (const name of names) {
    if (name.startsWith('.')) continue
    const ext = extname(name).toLowerCase()
    if (!AUDIO_EXTENSIONS.has(ext)) continue
    if (expects.length > 0 && !expects.includes(ext.slice(1))) continue
    const path = join(dir, name)
    if ((await stat(path).catch(() => null))?.isFile()) files.push(path)
  }
  return files.sort()
}

const tail = (text: string): string =>
  text.slice(-TAIL_BYTES).trim().split('\n').slice(-2).join(' | ')

export function createToolProvider(deps: ToolProviderDeps): AudioProvider {
  const exists =
    deps.exists ?? (async (path: string) => (await stat(path).catch(() => null))?.isFile() === true)
  const spawn = deps.spawn ?? (nodeSpawn as unknown as ToolSpawn)

  return {
    id: 'tool',
    available: async () => {
      const path = deps.path()
      return path !== '' && (await exists(path))
    },
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      const track: SpotifyTrackMeta = ctx.track
      const args = buildToolArgs(deps.args(), {
        spotifyUrl: track.id ? canonicalSpotifyUrl({ kind: 'track', id: track.id }) : '',
        isrc: track.isrc ?? '',
        outDir: ctx.tmpDir,
        quality: deps.quality()
      })
      // A template that needs an ISRC (or a link) for a track that has none: nothing to ask for.
      if (!args) return { ok: false, kind: 'no-match' }
      const file = deps.path()
      ctx.onPhase('downloading')
      const run = await new Promise<
        { code: number | null; output: string } | { error: NodeJS.ErrnoException } | 'cancelled'
      >((resolve) => {
        let child: ChildProcess
        try {
          child = spawn(file, args, {
            cwd: ctx.tmpDir,
            env: deps.env ?? minimalEnv(),
            shell: false,
            windowsHide: true
          })
        } catch (error) {
          resolve({ error: error as NodeJS.ErrnoException })
          return
        }
        let output = ''
        let settled = false
        const finish = (value: Parameters<typeof resolve>[0]): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          ctx.signal.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const onAbort = (): void => {
          child.kill()
          finish('cancelled')
        }
        const timer = setTimeout(() => {
          child.kill()
          finish({ code: null, output: 'The tool took longer than 10 minutes' })
        }, deps.timeoutMs ?? TOOL_TIMEOUT_MS)
        const take = (chunk: Buffer): void => {
          output = (output + chunk.toString('utf8')).slice(-TAIL_BYTES)
        }
        child.stdout?.on('data', take)
        child.stderr?.on('data', take)
        child.once('error', (error) => finish({ error: error as NodeJS.ErrnoException }))
        child.once('close', (code) => finish({ code, output }))
        if (ctx.signal.aborted) onAbort()
        else ctx.signal.addEventListener('abort', onAbort, { once: true })
      })

      if (run === 'cancelled') return { ok: false, kind: 'transient', message: 'Cancelled' }
      if ('error' in run) {
        const code = run.error.code
        if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
          return { ok: false, kind: 'fatal', message: 'The tool could not be started' }
        }
        return { ok: false, kind: 'failed', message: run.error.message }
      }
      if (run.code !== 0) {
        deps.log?.('warn', 'tool failed', { code: run.code })
        return {
          ok: false,
          kind: 'failed',
          message:
            run.code === null ? run.output : `The tool failed (${run.code}): ${tail(run.output)}`
        }
      }
      const files = await audioFiles(ctx.tmpDir, deps.expects())
      if (files.length !== 1) {
        return {
          ok: false,
          kind: 'failed',
          message:
            files.length === 0
              ? 'The tool did not write an audio file'
              : `The tool wrote ${files.length} audio files, not one`
        }
      }
      return { ok: true, file: files[0] }
    }
  }
}
