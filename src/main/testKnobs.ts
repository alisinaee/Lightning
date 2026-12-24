import { app } from 'electron'
import { isIP } from 'node:net'
import type { NetworkInterfaceInfo, NetworkInterfaceKind } from '../shared/types'

// Overrides for the end-to-end suite (e2e/), read from the environment. A packaged build ignores
// all of them, so a shipped app can't be steered through its environment variables.
const env: NodeJS.ProcessEnv = app?.isPackaged ? {} : process.env

function positiveNumber(name: string, fallback: number): number {
  const value = Number(env[name])
  return value > 0 ? value : fallback
}

export const testKnobs = {
  userDataDir: env['LIGHTNING_USER_DATA'],
  /** The language an e2e run uses (the suite's selectors are English), whatever the setting says. Null
   * outside e2e runs. */
  forcedLanguage:
    process.env['LIGHTNING_USER_DATA'] && !app?.isPackaged
      ? (env['LIGHTNING_E2E_LANG'] ?? 'en')
      : null,
  /** e2e runs start past the first-run intro and tour (they would cover what a test clicks),
   * unless a test sets LIGHTNING_E2E_FIRST_RUN=1 to look at them. */
  skipFirstRun: Boolean(env['LIGHTNING_USER_DATA']) && env['LIGHTNING_E2E_FIRST_RUN'] !== '1',
  /** Keeps the window off-screen so a test run doesn't pop windows up over the desktop. */
  hideWindow: env['LIGHTNING_E2E_HIDE_WINDOW'] === '1',
  /** With hideWindow: windows are drawn on screen after all, never focused. For CI machines, where
   * nobody is disturbed: Windows and Linux draw a hidden window about once a second. */
  drawWindow: env['LIGHTNING_E2E_DRAW_WINDOW'] === '1',
  blockBytes: positiveNumber('LIGHTNING_E2E_BLOCK_BYTES', 8 * 1024 * 1024),
  retryBaseDelayMs: positiveNumber('LIGHTNING_E2E_RETRY_BASE_MS', 1000),
  connectTimeoutMs: positiveNumber('LIGHTNING_E2E_CONNECT_MS', 10_000),
  /** How long a server that keeps answering busy (429, 503, …) is waited out; see
   * downloadManager.ts. */
  serverBusyForMs: positiveNumber('LIGHTNING_E2E_SERVER_BUSY_MS', 5 * 60_000),
  slowWarmupMs: positiveNumber('LIGHTNING_E2E_SLOW_WARMUP_MS', 5_000),
  slowForMs: positiveNumber('LIGHTNING_E2E_SLOW_FOR_MS', 10_000),
  silentAfterMs: positiveNumber('LIGHTNING_E2E_SILENT_MS', 5_000),
  hedgeAfterMs: positiveNumber('LIGHTNING_E2E_HEDGE_MS', 2_000),
  /** How long a magnet link may take to find peers that send its metadata. */
  magnetTimeoutMs: positiveNumber('LIGHTNING_E2E_MAGNET_MS', 3 * 60_000),
  /** How long a magnet link only the DHT can help keeps looking once its first search finds no
   * one (Deluge's magnet prefetch also waits 30 s). */
  magnetGraceMs: positiveNumber('LIGHTNING_E2E_MAGNET_GRACE_MS', 30_000),
  /** A fixed time between a download's updates to the window, whatever the window shows (the
   * suite's windows are hidden, which would otherwise slow them). 0: by what is visible. */
  uiUpdateMs: positiveNumber('LIGHTNING_E2E_UI_UPDATE_MS', 0),
  /** Makes the panel under the menu-bar icon without the icon, kept supplied while hidden, so a
   * test can read it. */
  trayPanel: env['LIGHTNING_E2E_TRAY_PANEL'] === '1',
  /** Tests turn the DHT off, so a run never reaches out to the internet's DHT nodes. */
  torrentDht: env['LIGHTNING_E2E_DHT'] !== '0',
  /** Skips the real GitHub check and pretends this version is available, for exercising the
   * update banner without needing an actual newer release published. */
  forceUpdateVersion: env['LIGHTNING_FORCE_UPDATE_VERSION'],
  /** Answers the "downloads finished" question without a dialog (nothing, quit, sleep, shutdown). */
  finishedAction: env['LIGHTNING_E2E_FINISHED_ACTION']
}

let stallTimeoutSec = 20

/** Sets the stall timeout the user chose (Settings → Network → Advanced). */
export function setStallTimeoutSec(seconds: number): void {
  stallTimeoutSec = seconds
}

/** How long a connection may go without data before it counts as stalled. The suite's override
 * wins; otherwise the user's setting. Read on every call, so a change applies to new work. */
export function stallTimeoutMs(): number {
  const fromEnv = Number(env['LIGHTNING_E2E_STALL_MS'])
  return fromEnv > 0 ? fromEnv : stallTimeoutSec * 1000
}

/** How long a network must have stayed up before an Auto group starts a file on it. A network
 * that keeps dropping out and coming back (a bad cable or adapter) would otherwise get a new file
 * each time it returned, and every file it lost would pile up on the other networks. Read on every
 * call, so a test can change it. */
export function networkStableMs(): number {
  const value = app?.isPackaged ? 0 : Number(process.env['LIGHTNING_E2E_NETWORK_STABLE_MS'])
  return value > 0 ? value : 20_000
}

/** `LIGHTNING_E2E_STREAMS=2` fixes how many streams each network runs and turns the automatic
 * sizing off, so a test can count requests. Read on every call rather than once, so a test can
 * change it between downloads. */
export function testStreamsPerNetwork(): number | null {
  if (app?.isPackaged) return null
  const value = Number(process.env['LIGHTNING_E2E_STREAMS'])
  return value > 0 ? value : null
}

/** `LIGHTNING_E2E_INTERFACES=a=127.0.0.1,b=192.168.1.5` (each `id=address=subnet=kind=name`, kind
 * one of ethernet, wifi, usb, vpn; name optional) replaces the real interface list. Read on
 * every call rather than once, so a test can make a network "disappear" mid-download by
 * rewriting process.env in the main process. */
export function testInterfaces(): NetworkInterfaceInfo[] | null {
  if (app?.isPackaged) return null
  const raw = process.env['LIGHTNING_E2E_INTERFACES']
  if (raw === undefined) return null
  return raw
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [id, address, subnet, kind, name] = entry.split('=')
      const lowered = id.toLowerCase()
      const inferredKind: NetworkInterfaceKind =
        kind === 'usb' || kind === 'wifi' || kind === 'vpn' || kind === 'ethernet'
          ? kind
          : lowered.includes('wi-fi') || lowered.includes('wifi')
            ? 'wifi'
            : 'ethernet'
      return {
        id,
        device: id,
        displayName: name || id,
        addresses: [{ address, family: isIP(address) === 6 ? 6 : 4, subnet: subnet || undefined }],
        kind: inferredKind
      }
    })
}
