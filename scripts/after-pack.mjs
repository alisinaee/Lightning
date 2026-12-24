// electron-builder afterPack hook: makes sure each app carries what it should, and nothing else.
//   - An Intel Mac app gets an Intel ffmpeg: ffmpeg-static installs only this machine's own.
//   - A Mac app without a program it runs (tdl, yt-dlp, ffmpeg), or with one for the other chip,
//     fails the build. electron-builder only warns when a folder it should copy isn't there.
//     So does one without koffi's library, which pins downloads to the chosen network.
//   - A Windows or Linux app without one of those programs fails the build too.
//   - The archive holds only what electron-builder.yml lists, never local working files.
import { execFileSync } from 'node:child_process'
import { copyFileSync, chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listPackage } from '@electron/asar'
import { Arch } from 'electron-builder'
import checkTorrentPackage from './check-torrent-package.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKED = new Set(['out', 'resources', 'node_modules', 'package.json', 'LICENSE'])

/** ffmpeg-static's own build for `arch`, downloaded by its installer into vendor/ffmpeg/. */
function ffmpegFor(arch) {
  const target = join(root, 'vendor', 'ffmpeg', `darwin-${arch}`, 'ffmpeg')
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true })
    execFileSync(process.execPath, [join(root, 'node_modules/ffmpeg-static/install.js')], {
      stdio: 'inherit',
      env: {
        ...process.env,
        FFMPEG_BIN: target,
        npm_config_platform: 'darwin',
        npm_config_arch: arch
      }
    })
  }
  return target
}

const lipoName = { x64: 'x86_64', arm64: 'arm64' }

/** @param {import('electron-builder').AfterPackContext} context */
export default async function afterPack(context) {
  await checkTorrentPackage(context)
  const resources = context.packager.getResourcesDir(context.appOutDir)

  const packed = listPackage(join(resources, 'app.asar'))
  const extra = new Set(
    packed.map((entry) => entry.split(/[\\/]/)[1]).filter((name) => !PACKED.has(name))
  )
  if (extra.size) throw new Error(`Not meant for the packaged app: ${[...extra].join(', ')}`)

  const arch = Arch[context.arch]
  if (context.electronPlatformName !== 'darwin') {
    const windows = context.electronPlatformName === 'win32'
    const exe = windows ? '.exe' : ''
    for (const program of [
      `tdl/tdl${exe}`,
      `yt-dlp/yt-dlp${exe}`,
      windows ? 'app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe' : 'ffmpeg/ffmpeg'
    ]) {
      if (!existsSync(join(resources, program))) {
        throw new Error(
          `${program} is missing: run npm run fetch-tdl / fetch-yt-dlp / fetch-ffmpeg for ${context.electronPlatformName}-${arch}`
        )
      }
    }
    if (!windows && !packed.includes(`/node_modules/koffi/build/koffi/linux_${arch}/koffi.node`)) {
      throw new Error(`koffi for linux-${arch} is missing: downloads could not pick their network`)
    }
    // Linux uses the ffmpeg checked above; ffmpeg-static's would only add its size.
    if (!windows) {
      rmSync(join(resources, 'app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg'), {
        force: true
      })
    }
    return
  }
  if (!packed.includes(`/node_modules/koffi/build/koffi/darwin_${arch}/koffi.node`)) {
    throw new Error(`koffi for darwin-${arch} is missing: downloads could not pick their network`)
  }
  const ffmpeg = join(resources, 'app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg')
  if (arch !== process.arch) {
    copyFileSync(ffmpegFor(arch), ffmpeg)
    chmodSync(ffmpeg, 0o755)
  }
  for (const program of [
    ffmpeg,
    join(resources, 'tdl/tdl'),
    join(resources, 'yt-dlp/yt-dlp_macos')
  ]) {
    if (!existsSync(program)) {
      throw new Error(
        `${program} is missing: run npm run fetch-tdl / fetch-yt-dlp for darwin-${arch}`
      )
    }
    const archs = execFileSync('lipo', ['-archs', program], { encoding: 'utf-8' }).trim().split(' ')
    if (!archs.includes(lipoName[arch])) {
      throw new Error(`${program} is for ${archs.join(', ')}, not ${arch}`)
    }
  }
}
