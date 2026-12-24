import type {} from '../src/preload/globals'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import type { IpcContract } from '../src/shared/ipc-contract'
import { applyDownloadUpdate } from '../src/shared/downloadUpdate'
import { splitUrlCredentials } from '../src/shared/requestHeaders'
import type {
  DownloadState,
  DownloadStatus,
  DownloadUpdate,
  Checksum,
  HttpDownloadState,
  RequestExtras,
  TorrentDownloadState
} from '../src/shared/types'
import { Origin, sha256, type OriginOptions } from './origin'

export { expect }

export function expectHttp(state: DownloadState): HttpDownloadState {
  expect(state.kind).toBe('http')
  if (state.kind !== 'http') throw new Error('Expected an HTTP download')
  return state
}

export function expectTorrent(state: DownloadState): TorrentDownloadState {
  expect(state.kind).toBe('torrent')
  if (state.kind !== 'torrent') throw new Error('Expected a torrent download')
  return state
}

export const PROJECT_ROOT = resolve(__dirname, '..')

/** Small blocks so a ~1 MB test file still splits into many of them. */
export const BLOCK = 64 * 1024

/**
 * The second test "network": this machine's LAN address. A request bound to it still reaches
 * the loopback test server, but arrives from a different source address — which is how the
 * server tells the two networks apart. Found (and checked to work) by global-setup.ts; null
 * where there's no usable one, and the multi-network tests skip.
 */
export const LAN_ADDRESS = process.env.LIGHTNING_E2E_LAN || null

export const NETWORKS = LAN_ADDRESS
  ? { a: '127.0.0.1', b: LAN_ADDRESS }
  : ({ a: '127.0.0.1' } as Record<string, string>)

export function interfacesEnv(networks: Record<string, string>): string {
  return Object.entries(networks)
    .map(([id, address]) => `${id}=${address}`)
    .join(',')
}

type Api = {
  [K in keyof IpcContract]: (...args: IpcContract[K]['args']) => Promise<IpcContract[K]['result']>
}

interface StartOptions {
  networks?: string[]
  /** Streams per network, fixed so a test can count requests; 'auto' lets the app decide. */
  connections?: number | 'auto'
  /** With connections 'auto': the streams per network picked on the start screen. */
  streamsPerNetwork?: number
  fileName?: string
  destinationDir?: string
  /** For a torrent: the files to download, by index. */
  selectedFiles?: number[]
  /** Headers, Referer, Cookie or sign-in details the requests carry. */
  extras?: RequestExtras
  /** A hash the finished file is checked against. */
  checksum?: Checksum
}

interface Tracked {
  expectedSha: string
  /** Files already in the destination folder before this download started. */
  destBefore: string[]
  destinationDir: string
}

/**
 * Drives one Lightning instance through the same `window.lightning` API the renderer uses — nothing
 * below this reaches into the main process's internals, so refactoring them can't break a test
 * that still describes correct behavior.
 */
export class LightningApp {
  electronApp!: ElectronApplication
  page!: Page
  /** Every downloadUpdated state, one array per app launch (a relaunch starts a new one). */
  readonly sessions: DownloadState[][] = []
  /** The same, as the window was sent them: only the blocks that changed. */
  readonly updates: DownloadUpdate[][] = []
  readonly tracked = new Map<string, Tracked>()
  readonly output: string[] = []
  alive = false

  /** The app's own main process (electronApp.process() can be a shell around it). */
  private mainPid = 0

  constructor(
    readonly dirs: { userData: string; dest: string },
    private extraEnv: Record<string, string> = {}
  ) {}

  /** The startup update check would ask GitHub, and a real newer release then raises a dialog
   * over every test. A pretend release, already dismissed, keeps the window clear (a test that
   * wants the dialog sets LIGHTNING_FORCE_UPDATE_VERSION itself). */
  private async quietUpdateCheck(): Promise<void> {
    const file = join(this.dirs.userData, 'app-settings.json')
    let saved: Record<string, unknown> = {}
    try {
      saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    } catch {
      // No settings yet.
    }
    if (saved.dismissedUpdateVersion !== undefined) return
    await mkdir(this.dirs.userData, { recursive: true })
    // The Logs and Debug buttons are off by default; the specs that use them find them on.
    const prefs = { showLogs: true, showDebug: true, ...(saved.prefs as object | undefined) }
    await writeFile(file, JSON.stringify({ ...saved, prefs, dismissedUpdateVersion: '0.0.1-e2e' }))
  }

  /** `args` follow the app on its command line, as a link the OS hands over would. */
  async launch(extraEnv: Record<string, string> = {}, args: string[] = []): Promise<this> {
    Object.assign(this.extraEnv, extraEnv)
    await this.quietUpdateCheck()
    let retries = 5
    while (true) {
      try {
        this.electronApp = await electron.launch({
          args: [PROJECT_ROOT, ...args, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
          env: {
            ...(process.env as Record<string, string>),
            LIGHTNING_USER_DATA: this.dirs.userData,
            LIGHTNING_E2E_HIDE_WINDOW: '1',
            // On a CI machine the window is drawn: hidden, it gets about one frame a second there,
            // and every click waits for two.
            LIGHTNING_E2E_DRAW_WINDOW: process.env.CI && process.platform !== 'darwin' ? '1' : '',
            LIGHTNING_E2E_BLOCK_BYTES: String(BLOCK),
            LIGHTNING_E2E_RETRY_BASE_MS: '20',
            LIGHTNING_E2E_STALL_MS: '1500',
            // The suite's window is hidden: updates still come as often as when it is in front.
            LIGHTNING_E2E_UI_UPDATE_MS: '200',
            // A network counts for an Auto group at once, unless a test is about waiting for it.
            LIGHTNING_E2E_NETWORK_STABLE_MS: '1',
            // A busy server gives up after its retries alone, as any other wrong answer does,
            // unless a test waits it out on purpose.
            LIGHTNING_E2E_SERVER_BUSY_MS: '1',
            // Off unless a test asks for it: a hedge is an extra request, and most tests count them.
            LIGHTNING_E2E_HEDGE_MS: '600000',
            // A failed download stays failed unless a test turns its own retrying on.
            LIGHTNING_E2E_AUTO_RETRY_MS: '0',
            // Fixed for the same reason, and for downloads started through the UI.
            LIGHTNING_E2E_STREAMS: '2',
            LIGHTNING_E2E_INTERFACES: interfacesEnv(NETWORKS),
            // Torrent tests find their peers from the link itself; a run never joins the real DHT.
            LIGHTNING_E2E_DHT: '0',
            LIGHTNING_FORCE_UPDATE_VERSION: '0.0.1-e2e',
            ...this.extraEnv
          }
        })
        break
      } catch (e: unknown) {
        if (retries-- > 0 && e instanceof Error && e.message?.includes('ETXTBSY')) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          continue
        }
        throw e
      }
    }
    const child = this.electronApp.process()
    child.stdout?.on('data', (data) => this.output.push(String(data)))
    child.stderr?.on('data', (data) => this.output.push(String(data)))
    this.alive = true
    this.mainPid = await this.electronApp.evaluate(() => process.pid)

    this.page = await this.electronApp.firstWindow()
    // With the menu-bar panel made (LIGHTNING_E2E_TRAY_PANEL), the first window to show up can be
    // that one: the app's own window is the one that is not it.
    for (let tries = 0; tries < 200 && this.page.url().includes('tray.html'); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      this.page =
        this.electronApp.windows().find((page) => !page.url().includes('tray.html')) ?? this.page
    }
    await this.page.waitForLoadState('domcontentloaded')
    const session: DownloadState[] = []
    const updates: DownloadUpdate[] = []
    this.sessions.push(session)
    this.updates.push(updates)
    // Kept whole, the way the window puts them together: each download from its own last state.
    const latest = new Map<string, DownloadState>()
    await this.page.exposeFunction('__lightningRecord', (update: DownloadUpdate) => {
      updates.push(update)
      const previous = latest.get(update.state.id) ?? null
      const state = applyDownloadUpdate(previous, update)
      if (state && state !== previous) {
        latest.set(state.id, state)
        session.push(state)
      }
    })
    await this.page.evaluate(() => {
      const w = window as unknown as { __lightningRecord: (s: unknown) => void }
      window.lightning.onDownloadUpdated((update) => w.__lightningRecord(update))
    })
    return this
  }

  /** Kills the main process outright — no before-quit, no suspend: a crash or power cut. */
  async kill(): Promise<void> {
    const child = this.electronApp.process()
    const exited = new Promise((resolve) => child.once('exit', resolve))
    // Not child.kill(): on Windows Playwright starts the app through a shell, and killing that
    // leaves Lightning itself running, holding its files and turning every new launch away.
    process.kill(this.mainPid, 'SIGKILL')
    await exited
    this.alive = false
  }

  /** Normal quit — runs before-quit, which suspends (pauses and persists) the download. */
  async quit(): Promise<void> {
    await this.electronApp.close()
    this.alive = false
  }

  async relaunch(extraEnv: Record<string, string> = {}): Promise<this> {
    if (this.alive) await this.quit()
    return this.launch(extraEnv)
  }

  api: Api = new Proxy({} as Api, {
    get:
      (_target, name: string) =>
      (...args: unknown[]) =>
        this.page.evaluate(
          ([method, params]) =>
            (window.lightning as unknown as Record<string, (...a: unknown[]) => unknown>)[method](
              ...params
            ),
          [name, args] as const
        )
  })

  /** Opens Settings (its own window) from the title bar, at `pageName` when given, and returns
   * that window's page. */
  async openSettings(pageName?: string): Promise<Page> {
    const find = (): Page | undefined =>
      this.electronApp
        .windows()
        .find((page) => !page.isClosed() && page.url().includes('#settings'))
    await this.page.getByRole('button', { name: 'Settings', exact: true }).click()
    // Another window (the menu-bar panel) can appear first: wait for the one that is Settings.
    let settings = find()
    for (let tries = 0; !settings && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      settings = find()
    }
    if (!settings) throw new Error('Settings did not open')
    await settings.waitForLoadState('domcontentloaded')
    if (pageName) {
      await settings.getByRole('button', { name: pageName, exact: true }).first().click()
    }
    return settings
  }

  /** Closes the Settings window, if it is open. */
  async closeSettings(): Promise<void> {
    const open = this.electronApp.windows().filter((page) => page.url().includes('#settings'))
    const closed = Promise.all(open.map((page) => page.waitForEvent('close').catch(() => {})))
    await this.evaluateMain(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.webContents.getURL().includes('#settings')) window.close()
      }
    }, null)
    await closed
  }

  /** Main-process code, e.g. to replace a dialog or make a network disappear. */
  evaluateMain<R, A>(fn: (electron: typeof import('electron'), arg: A) => R, arg: A): Promise<R> {
    return this.electronApp.evaluate(fn as never, arg) as Promise<R>
  }

  /** Sets how many streams the next download runs per network (see StartOptions). */
  private async pinStreams(connections: number | 'auto' = 2): Promise<void> {
    await this.evaluateMain(
      (_electron, value) => {
        if (value === null) delete process.env.LIGHTNING_E2E_STREAMS
        else process.env.LIGHTNING_E2E_STREAMS = value
      },
      connections === 'auto' ? null : String(connections)
    )
  }

  /** Probes and starts `url` exactly the way IdleScreen's Start button does. */
  async start(url: string, expectedSha: string, options: StartOptions = {}): Promise<string> {
    await this.pinStreams(options.connections)
    await this.api.listInterfaces()
    const probe = await this.api.probeUrl(url, options.extras)
    const multiChunk = probe.supportsRanges && probe.totalBytes !== null
    const networks = options.networks ?? ['a']
    const destinationDir = options.destinationDir ?? this.dirs.dest
    const destBefore = existsSync(destinationDir) ? await readdir(destinationDir) : []

    const common = {
      url: probe.finalUrl,
      destinationDir,
      suggestedFileName: options.fileName ?? probe.suggestedFileName,
      totalBytes: probe.totalBytes ?? 0,
      supportsRanges: multiChunk,
      interfaceIds: multiChunk ? networks : networks.slice(0, 1),
      etag: probe.etag,
      lastModified: probe.lastModified,
      // As the dialogs do: sign-in details written into the link go along as auth.
      ...(probe.kind === 'http'
        ? { auth: splitUrlCredentials(url).auth, ...options.extras, checksum: options.checksum }
        : {})
    }
    const id = await this.api.startDownload(
      probe.kind === 'torrent'
        ? {
            ...common,
            kind: 'torrent',
            infoHash: probe.torrent.infoHash,
            selectedFiles: options.selectedFiles
          }
        : {
            ...common,
            kind: 'http',
            requestedUrl: probe.requestedUrl,
            streamsPerNetwork: options.streamsPerNetwork
          }
    )
    this.tracked.set(id, { expectedSha, destBefore, destinationDir })
    return id
  }

  /** For downloads started through the UI rather than start(): declares what the next one
   * should produce, so the automatic checks can verify it. Call before clicking Start. */
  async expectNextDownload(expectedSha: string): Promise<void> {
    this.nextDownload = {
      expectedSha,
      destBefore: await readdir(this.dirs.dest),
      destinationDir: this.dirs.dest
    }
  }

  nextDownload: Tracked | null = null

  /** Opens New download as its button does, and gives its link field. */
  async newDownload(): Promise<Locator> {
    const link = this.page.getByRole('textbox', { name: 'Link' })
    if (!(await link.isVisible())) {
      await this.page.getByRole('button', { name: 'New download' }).first().click()
      await this.page.getByRole('menuitem', { name: 'One link' }).click()
    }
    return link
  }

  /** Every download, running or finished, oldest first. A finished one comes from history, so it
   * has no work units left. */
  async all(): Promise<DownloadState[]> {
    const running = (await this.api.listDownloads()).map((snapshot) =>
      applyDownloadUpdate(null, snapshot)!
    )
    // As the window was last sent it, when this launch saw it finish: blocks and all.
    const seen = this.sessions.at(-1) ?? []
    const finished = (await this.api.listHistory()).map((entry): DownloadState => {
      const last = seen.findLast((state) => state.id === entry.id)
      if (last?.status === 'completed') return last
      return entry.kind === 'http'
        ? { ...entry, blocks: [], streams: [] }
        : { ...entry, pieces: [], peers: [] }
    })
    // One that finished between the two calls is in both: history has its final state.
    const done = new Set(finished.map((state) => state.id))
    return [...running.filter((state) => !done.has(state.id)), ...finished].sort(
      (a, b) => a.startedAt - b.startedAt
    )
  }

  /** The download started last. */
  async current(): Promise<DownloadState | null> {
    return (await this.all()).at(-1) ?? null
  }

  /** One download by id, wherever it is. */
  async byId(id: string): Promise<DownloadState | null> {
    return (await this.all()).find((state) => state.id === id) ?? null
  }

  async waitForStatus(
    status: DownloadStatus | DownloadStatus[],
    timeout = 20_000
  ): Promise<DownloadState> {
    const wanted = Array.isArray(status) ? status : [status]
    return this.waitUntil((state) => wanted.includes(state.status), timeout)
  }

  async waitForHttpStatus(
    status: DownloadStatus | DownloadStatus[],
    timeout = 20_000
  ): Promise<HttpDownloadState> {
    return expectHttp(await this.waitForStatus(status, timeout))
  }

  async waitForTorrentStatus(
    status: DownloadStatus | DownloadStatus[],
    timeout = 20_000
  ): Promise<TorrentDownloadState> {
    return expectTorrent(await this.waitForStatus(status, timeout))
  }

  async currentHttp(): Promise<HttpDownloadState | null> {
    const state = await this.current()
    return state ? expectHttp(state) : null
  }

  async currentTorrent(): Promise<TorrentDownloadState | null> {
    const state = await this.current()
    return state ? expectTorrent(state) : null
  }

  /** Waits until the download state matches `predicate`. A timeout says what the state was
   * instead, so a hang shows the last progress and state. */
  async waitUntil(
    predicate: (state: DownloadState) => boolean,
    timeout = 20_000
  ): Promise<DownloadState> {
    const deadline = Date.now() + timeout
    let state: DownloadState | null = null
    while (Date.now() < deadline) {
      state = await this.current()
      if (state && predicate(state)) return state
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const networks = state?.networks.map(
      (network) => `${network.id}:${network.status}${network.error ? ` (${network.error})` : ''}`
    )
    const connections = state
      ? (state.kind === 'http' ? state.streams : state.peers).map(
          (connection) => `${connection.interfaceId}:${connection.status}`
        )
      : undefined
    throw new Error(
      `Timed out after ${timeout} ms waiting on the download. Last seen: ${
        state
          ? `status=${state.status}${state.error ? `, error="${state.error}"` : ''}, bytes=${state.bytesDownloaded}/${state.totalBytes}, networks=[${networks?.join(', ')}], connections=[${connections?.join(', ')}]`
          : 'no current download'
      }`
    )
  }
}

// --- invariants --------------------------------------------------------------------------------

const ALLOWED_NEXT: Record<DownloadStatus, DownloadStatus[]> = {
  queued: ['queued', 'downloading', 'paused', 'cancelled'],
  downloading: ['downloading', 'paused', 'completed', 'error', 'cancelled'],
  // Resumed: at once, or into the queue when it's full.
  paused: ['paused', 'downloading', 'queued', 'error', 'cancelled'],
  completed: ['completed'],
  // Resumed, or removed by the user.
  error: ['error', 'downloading', 'queued', 'cancelled'],
  cancelled: ['cancelled']
}

/** Rules every download event must satisfy, whatever the scenario. */
export function checkEvents(sessions: DownloadState[][]): void {
  for (const events of sessions) {
    const lastStatus = new Map<string, DownloadStatus>()
    for (const state of events) {
      const label = `${state.id} @ ${state.status}`
      if (state.totalBytes > 0) {
        expect(state.bytesDownloaded, `${label}: bytesDownloaded ≤ totalBytes`).toBeLessThanOrEqual(
          state.totalBytes
        )
      }
      const units = state.kind === 'http' ? state.blocks : state.pieces
      expect(
        units.every((unit, index) => unit.index === index),
        `${label}: every work unit is there, in order`
      ).toBe(true)
      expect(units.length, `${label}: as many work units as planned`).toBe(
        state.kind === 'http' ? state.totalBlocks : state.totalPieces
      )
      for (const unit of units) {
        const attributed = Object.values(unit.bytesByInterface).reduce((a, b) => a + b, 0)
        // Called only to fail: with hundreds of blocks in hundreds of updates, an expect() for each
        // took a slow machine longer than the test itself.
        if (attributed !== unit.bytesDownloaded) {
          expect(attributed, `${label}: unit ${unit.index} attribution sums to its bytes`).toBe(
            unit.bytesDownloaded
          )
        }
        if (unit.rangeEnd !== null) {
          const size = unit.rangeEnd - unit.rangeStart + 1
          if (!(unit.bytesDownloaded <= size)) {
            expect(
              unit.bytesDownloaded,
              `${label}: unit ${unit.index} within its size`
            ).toBeLessThanOrEqual(size)
          }
          if (unit.status === 'completed' && unit.bytesDownloaded !== size) {
            expect(unit.bytesDownloaded, `${label}: completed unit ${unit.index} is full`).toBe(
              size
            )
          }
        }
        if (unit.kind === 'torrent') {
          expect(unit.provisionalBytes).toBeGreaterThanOrEqual(0)
          expect(unit.provisionalBytes).toBeLessThanOrEqual(
            unit.rangeEnd === null ? 0 : unit.rangeEnd - unit.rangeStart + 1
          )
        }
      }
      if (state.kind === 'torrent') {
        // Peers are connections, not piece owners. Each belongs to one known network and exposes
        // only transfer telemetry; verified progress belongs to pieces above.
        for (const peer of state.peers) {
          expect(
            state.networks.map((network) => network.id),
            `${label}: peer ${peer.id} is on a network of this download`
          ).toContain(peer.interfaceId)
          expect(['connected', 'receiving']).toContain(peer.status)
        }
        const uploaded = state.networks.reduce((sum, network) => sum + network.bytesUploaded, 0)
        expect(uploaded, `${label}: the networks' uploads add up to the download's`).toBe(
          state.bytesUploaded
        )
      } else if (state.status === 'downloading') {
        // A stream holds a block exactly while it is fetching it. A block has at most one stream
        // fetching it for real from where it has got to, two racing that one as hedges, and any
        // number fetching parts split off further on; it is in flight whenever the first is
        // there. What the stream rows show is only as true as this.
        const primaries = new Map<number, number>()
        const hedges = new Map<number, number>()
        for (const stream of state.streams) {
          const holding = stream.currentBlockIndex !== undefined
          expect(holding, `${label}: stream ${stream.id} (${stream.status}) holds a block`).toBe(
            stream.status === 'downloading'
          )
          if (stream.currentBlockIndex === undefined) {
            expect(stream.hedge, `${label}: idle stream ${stream.id} is not racing`).toBeFalsy()
            expect(stream.split, `${label}: idle stream ${stream.id} is not splitting`).toBeFalsy()
            continue
          }
          assert.ok(
            !(stream.hedge && stream.split),
            `${label}: stream ${stream.id} is a hedge or a split, not both`
          )
          if (stream.split) continue
          const tally = stream.hedge ? hedges : primaries
          tally.set(stream.currentBlockIndex, (tally.get(stream.currentBlockIndex) ?? 0) + 1)
        }
        for (const [index, count] of primaries) {
          expect(count, `${label}: block ${index} has one stream fetching it`).toBe(1)
        }
        for (const [index, count] of hedges) {
          expect(count, `${label}: block ${index} has at most two hedges`).toBeLessThanOrEqual(2)
        }
        for (const index of primaries.keys()) {
          expect(state.blocks[index]?.status, `${label}: held block ${index} is in flight`).toBe(
            'downloading'
          )
        }
      }
      const previous = lastStatus.get(state.id)
      if (previous) {
        expect(ALLOWED_NEXT[previous], `${state.id}: ${previous} → ${state.status}`).toContain(
          state.status
        )
      }
      lastStatus.set(state.id, state.status)
    }
  }
}

/** A folder's files as one hash: each file's path (relative, with `/`) and the SHA-256 of its
 * bytes, in path order. What a multi-file torrent's download is checked against. */
export function treeSha(files: { path: string; data: Buffer }[]): string {
  const lines = files
    .map((file) => `${file.path}\0${sha256(file.data)}\n`)
    .sort()
    .join('')
  return sha256(Buffer.from(lines))
}

/** sha256 of a file, or treeSha of a folder. */
export async function shaOfPath(path: string): Promise<string> {
  if (!(await stat(path)).isDirectory()) return sha256(await readFile(path))
  const entries = await readdir(path, { recursive: true, withFileTypes: true })
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const full = join(entry.parentPath, entry.name)
        return { path: relative(path, full).split(sep).join('/'), data: await readFile(full) }
      })
  )
  return treeSha(files)
}

async function openFilesUnder(pid: number, roots: string[]): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)('lsof', ['-Fn', '-p', String(pid)])
    return stdout
      .split('\n')
      .filter((line) => line.startsWith('n'))
      .map((line) => line.slice(1))
      .filter((path) => roots.some((root) => path.startsWith(root)))
  } catch {
    return [] // lsof missing — skip this check rather than fail on it
  }
}

/**
 * The end-of-test rules: once a download has finished (either way), what's on disk must be
 * exactly right. The one that matters most: `completed` never means wrong bytes.
 */
export async function checkFinalState(app: LightningApp): Promise<void> {
  const states = await app.all()
  const latest = states.at(-1)
  const checked = states.flatMap((state) => {
    const tracked = app.tracked.get(state.id) ?? (state === latest ? app.nextDownload : null)
    return tracked ? [{ state, tracked }] : []
  })
  // Any still under way: there's no final state to check yet.
  const terminal = (status: DownloadStatus): boolean =>
    ['completed', 'error', 'cancelled'].includes(status)
  if (checked.length === 0 || !checked.every(({ state }) => terminal(state.status))) return

  for (const { state, tracked } of checked) {
    // A failed download keeps its progress to be resumed until the user moves on, as the
    // window's New Download does: after that, nothing may be left.
    if (state.status === 'error') await app.api.removeDownload(state.id)

    if (state.status === 'completed') {
      expect(await shaOfPath(state.destinationPath), 'completed download matches its source').toBe(
        tracked.expectedSha
      )
    } else {
      expect(existsSync(state.destinationPath), 'no file left at the destination').toBe(false)
    }

    const stagingPath = `${state.destinationPath}.lightning`
    await expect
      .poll(() => existsSync(stagingPath), { message: 'staging file cleaned up', timeout: 5000 })
      .toBe(false)
  }

  // Each folder gains exactly the downloads that completed into it, and nothing else.
  for (const destinationDir of new Set(checked.map(({ tracked }) => tracked.destinationDir))) {
    const into = checked.filter(({ tracked }) => tracked.destinationDir === destinationDir)
    // As the folder was before the first of them started (later ones saw the earlier ones' files).
    const before = new Set(into[0].tracked.destBefore)
    const destAfter = existsSync(destinationDir) ? await readdir(destinationDir) : []
    // A finished download taken off the list leaves its file, which is right where it should be.
    const listed = new Set(states.map((state) => state.id))
    const unlisted = new Set(
      app.sessions
        .flat()
        .filter((state) => state.status === 'completed' && !listed.has(state.id))
        .map((state) => state.destinationPath.split(/[\\/]/).pop())
    )
    const added = destAfter.filter((name) => !before.has(name) && !unlisted.has(name)).sort()
    const expectedAdded = into
      .filter(({ state }) => state.status === 'completed')
      .map(({ state }) => state.destinationPath.split(/[\\/]/).pop())
      .sort()
    expect(added, 'no stray files (placeholders, partials) in the destination folder').toEqual(
      expectedAdded
    )
  }

  const pid = app.electronApp.process().pid
  if (pid) {
    await expect
      .poll(() => openFilesUnder(pid, [app.dirs.dest, join(app.dirs.userData, 'downloads')]), {
        message: 'no file handles left open on download files',
        timeout: 5000
      })
      .toEqual([])
  }
}

// --- fixtures ----------------------------------------------------------------------------------

/** A fresh userData + destination folder pair under the OS temp directory. */
export async function makeDirs(): Promise<{
  dirs: { userData: string; dest: string }
  dispose: () => Promise<void>
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lightning-e2e-')))
  const dirs = { userData: join(root, 'userData'), dest: join(root, 'dest') }
  await Promise.all([mkdir(dirs.userData), mkdir(dirs.dest)])
  return { dirs, dispose: () => rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}

interface Fixtures {
  /** Extra environment for the app, e.g. `test.use({ appEnv: { LIGHTNING_E2E_RETRY_BASE_MS: '2000' } })`. */
  appEnv: Record<string, string>
  dirs: { userData: string; dest: string }
  /** Starts a test server; every one started is stopped after the test. */
  serve: (options: OriginOptions) => Promise<Origin>
  lightning: LightningApp
  checks: void
}

export const test = base.extend<Fixtures>({
  appEnv: [{}, { option: true }],

  // eslint-disable-next-line no-empty-pattern
  dirs: async ({}, use) => {
    const { dirs, dispose } = await makeDirs()
    await use(dirs)
    await dispose()
  },

  // eslint-disable-next-line no-empty-pattern
  serve: async ({}, use, testInfo) => {
    const origins: Origin[] = []
    await use(async (options) => {
      const origin = await new Origin(options).start()
      origins.push(origin)
      return origin
    })
    if (testInfo.status !== testInfo.expectedStatus) {
      const log = origins.map((origin) => origin.log)
      await testInfo.attach('server-requests.json', { body: JSON.stringify(log, null, 2) })
    }
    await Promise.all(origins.map((origin) => origin.stop()))
  },

  lightning: async ({ dirs, appEnv }, use, testInfo) => {
    const app = new LightningApp(dirs, { ...appEnv })
    await app.launch()
    await use(app)
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach('download-events.json', {
        body: JSON.stringify(app.sessions, null, 2)
      })
      await testInfo.attach('app-output.txt', { body: app.output.join('') })
    }
    if (app.alive) await app.electronApp.close().catch(() => {})
  },

  checks: [
    async ({ lightning }, use, testInfo) => {
      await use()
      // A test already failing (or expected to fail) has said what it needed to.
      if (testInfo.status !== 'passed' || testInfo.expectedStatus !== 'passed') return
      checkEvents(lightning.sessions)
      // Listeners piling up on one stream or emitter: harmless today, a leak tomorrow.
      expect(lightning.output.join(''), 'the app warned of a listener leak').not.toContain(
        'MaxListenersExceededWarning'
      )
      if (lightning.alive) await checkFinalState(lightning)
    },
    { auto: true }
  ]
})
