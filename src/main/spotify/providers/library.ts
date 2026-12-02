// The "My music library" provider: copies the matching file from the person's own folders (see
// localLibrary.ts). COPYFILE_FICLONE makes it a cheap clone on filesystems that can; the original
// is never touched, the copy is what gets tagged. Pure Node.

import { constants } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { LocalLibrary } from '../localLibrary'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'

export function createLibraryProvider(deps: {
  library: LocalLibrary
  folders: () => string[]
}): AudioProvider {
  return {
    id: 'library',
    available: async () => deps.folders().length > 0 && deps.library.count() > 0,
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      ctx.onPhase('searching')
      const entry = deps.library.find(ctx.track)
      if (!entry) return { ok: false, kind: 'no-match' }
      const info = await stat(entry.path).catch(() => null)
      // The file moved since the last scan: the next scan drops it.
      if (!info?.isFile()) return { ok: false, kind: 'no-match' }
      ctx.onPhase('downloading')
      const target = join(ctx.tmpDir, `a${extname(entry.path).toLowerCase()}`)
      await copyFile(entry.path, target, constants.COPYFILE_FICLONE)
      ctx.onProgress(info.size, info.size, 0)
      return { ok: true, file: target }
    }
  }
}
