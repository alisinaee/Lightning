import { rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { app, nativeTheme } from 'electron'
import {
  ResolvedPrefs,
  DEFAULT_PREFS,
  DEFAULT_STATUS_BAR,
  TRAY_BUTTONS,
  GLASS_BLURS,
  type GlassBlur,
  TRAY_BUTTONS_MAX,
  SPEED_UNITS,
  type TrayButton,
  type SpeedUnit,
  type StatusBarPrefs,
  DOWNLOADS_AT_ONCE,
  type AppPrefs,
  type AppSettings,
  type NetworkPreference,
  type NetworkPreferences,
  type ProxyConfig,
  type ProxyType,
  type ThemeSource
} from '../shared/types'
import { vpnMigration } from '../shared/vpnDefault'
import { isProxyAddress } from '../shared/networks'
import { sanitizeSchedule } from '../shared/schedule'
import { readJson, updateJson } from './jsonFile'
import { hasClearPassword, keepSavedPasswords, proxyPasswords } from './proxyPasswords'

function settingsPath(): string {
  return join(app.getPath('userData'), 'app-settings.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VALID_PROXY_TYPES: readonly ProxyType[] = ['http', 'https', 'socks4', 'socks5']

function sanitizeProxyConfig(value: unknown): ProxyConfig | undefined {
  if (!isRecord(value)) return undefined
  const enabled = typeof value.enabled === 'boolean' ? value.enabled : false
  const type =
    typeof value.type === 'string' && (VALID_PROXY_TYPES as readonly string[]).includes(value.type)
      ? (value.type as ProxyType)
      : 'http'
  const host = typeof value.host === 'string' ? value.host.trim() : ''
  const port =
    typeof value.port === 'number' &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535
      ? value.port
      : 8080
  const username =
    typeof value.username === 'string' && value.username.length > 0 ? value.username : undefined
  const password =
    typeof value.password === 'string' && value.password.length > 0 ? value.password : undefined
  const sealedPassword =
    typeof value.sealedPassword === 'string' && value.sealedPassword.length > 0
      ? value.sealedPassword
      : undefined

  return {
    enabled,
    type,
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(sealedPassword ? { sealedPassword } : {})
  }
}

/** A rate or an amount of bytes: a positive whole number, or nothing. */
function byteCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined
}

/** Keeps only fields of the right type (what every reader downstream assumes, e.g.
 * NetworkEditPopover's `customName?.trim()`), entry by entry, rather than discarding every
 * network over one bad entry. An entry left with no field is dropped, so resetting a network
 * removes it from the file. */
function sanitizeNetworkPreferences(parsed: unknown): NetworkPreferences {
  if (!isRecord(parsed)) return {}

  const result: NetworkPreferences = {}
  for (const [id, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue
    const preference: NetworkPreference = {}
    if (typeof value.customName === 'string') preference.customName = value.customName
    if (typeof value.colorId === 'string') preference.colorId = value.colorId
    const proxy = sanitizeProxyConfig(value.proxy)
    if (proxy) preference.proxy = proxy
    if (typeof value.off === 'boolean') preference.off = value.off
    preference.speedLimit = byteCount(value.speedLimit)
    preference.dataLimit = byteCount(value.dataLimit)
    if (
      value.dataLimitPeriod === 'day' ||
      value.dataLimitPeriod === 'week' ||
      value.dataLimitPeriod === 'month'
    ) {
      preference.dataLimitPeriod = value.dataLimitPeriod
    }
    for (const key of Object.keys(preference) as (keyof NetworkPreference)[]) {
      if (preference[key] === undefined) delete preference[key]
    }
    if (Object.keys(preference).length > 0) result[id] = preference
  }
  return result
}

/** Trusts nothing past "this is valid JSON" — the file may be hand-edited or from an older
 * version, and a patch comes from the renderer. Every field is checked on its own, so one bad
 * value only loses that value. An `undefined` field in a patch clears it. */
function sanitizeSettings(parsed: unknown): AppSettings {
  if (!isRecord(parsed)) return {}

  const { themeSource, dismissedUpdateVersion, destinationDir, downloadsAtOnce } = parsed
  const settings: AppSettings = {}
  // 'system' was once an option — dropping it falls back to the OS appearance (loadThemeSource).
  if (themeSource === 'light' || themeSource === 'dark') settings.themeSource = themeSource
  if (typeof dismissedUpdateVersion === 'string') {
    settings.dismissedUpdateVersion = dismissedUpdateVersion
  }
  if (typeof destinationDir === 'string' && isAbsolute(destinationDir)) {
    settings.destinationDir = destinationDir
  }
  if (typeof parsed.telegramDir === 'string' && isAbsolute(parsed.telegramDir)) {
    settings.telegramDir = parsed.telegramDir
  }
  if (
    Number.isInteger(downloadsAtOnce) &&
    (downloadsAtOnce as number) >= DOWNLOADS_AT_ONCE.min &&
    (downloadsAtOnce as number) <= DOWNLOADS_AT_ONCE.max
  ) {
    settings.downloadsAtOnce = downloadsAtOnce as number
  }
  if (parsed.networkPreferences !== undefined) {
    settings.networkPreferences = sanitizeNetworkPreferences(parsed.networkPreferences)
  }
  const speedLimit = byteCount(parsed.speedLimit)
  if (speedLimit !== undefined) settings.speedLimit = speedLimit
  const slowModeSpeed = byteCount(parsed.slowModeSpeed)
  if (slowModeSpeed !== undefined) settings.slowModeSpeed = slowModeSpeed
  if (parsed.slowMode === true) settings.slowMode = true
  // Both ways: with VPN on by default, a saved false is a choice that must be kept.
  if (typeof parsed.useVpn === 'boolean') settings.useVpn = parsed.useVpn
  if (parsed.vpnDefaultMigrated === true) settings.vpnDefaultMigrated = true
  if (parsed.prefs !== undefined) settings.prefs = sanitizePrefs(parsed.prefs)
  if (
    typeof parsed.integrationToken === 'string' &&
    /^[0-9a-f]{64}$/.test(parsed.integrationToken)
  ) {
    settings.integrationToken = parsed.integrationToken
  }
  if (parsed.schedule !== undefined) settings.schedule = sanitizeSchedule(parsed.schedule)
  return settings
}

const PROXY_MODES = ['system', 'direct', 'manual'] as const

function flag(value: unknown): boolean | undefined {
  return value === true ? true : value === false ? false : undefined
}

function shortText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, 200) : undefined
}

/** The status bar choices that are what they should be: switches, and a row count from 1 to 12. */
export function sanitizeStatusBar(parsed: unknown): Partial<StatusBarPrefs> {
  if (!isRecord(parsed)) return {}
  const kept: Partial<StatusBarPrefs> = {}
  for (const key of Object.keys(DEFAULT_STATUS_BAR) as (keyof StatusBarPrefs)[]) {
    if (key === 'menuRows' || key === 'trayRows') {
      const rows = parsed[key]
      const most = key === 'menuRows' ? 12 : 10
      if (typeof rows === 'number' && Number.isInteger(rows) && rows >= 1 && rows <= most) {
        kept[key] = rows
      }
    } else if (key === 'trayButtons') {
      const list = parsed[key]
      if (Array.isArray(list)) {
        // The person's order, each button once, no more than the panel holds.
        const chosen = list.filter(
          (button, at) =>
            TRAY_BUTTONS.some((known) => known === button) && list.indexOf(button) === at
        )
        kept[key] = chosen.slice(0, TRAY_BUTTONS_MAX) as TrayButton[]
      }
    } else if (key === 'trayUnit') {
      const unit = parsed[key]
      if (SPEED_UNITS.some((known) => known === unit)) kept[key] = unit as SpeedUnit
    } else {
      const value = flag(parsed[key])
      if (value !== undefined) kept[key] = value
    }
  }
  return kept
}

/** Keeps a saved Settings page. Readers apply DEFAULT_PREFS for anything left out. */
export function sanitizePrefs(parsed: unknown): AppPrefs {
  if (!isRecord(parsed)) return {}
  const prefs: AppPrefs = {}
  const glass = parsed.glassTransparency
  if (typeof glass === 'number' && Number.isFinite(glass)) {
    prefs.glassTransparency = Math.min(90, Math.max(0, Math.round(glass)))
  }
  if (GLASS_BLURS.some((known) => known === parsed.glassBlur)) {
    prefs.glassBlur = parsed.glassBlur as GlassBlur
  }
  const scale = parsed.uiScale
  if (typeof scale === 'number' && scale >= 0.8 && scale <= 1.4) prefs.uiScale = scale
  if (['system', 'en', 'fa', 'ru'].includes(parsed.language as string)) {
    prefs.language = parsed.language as AppPrefs['language']
  }
  if (['amber', 'blue', 'teal', 'green', 'violet', 'rose'].includes(parsed.accent as string)) {
    prefs.accent = parsed.accent as AppPrefs['accent']
  }
  for (const key of [
    'notifyAdded',
    'notifyCompleted',
    'notifyFailed',
    'notifyWhenInactive',
    'preventSleep',
    'closeToBackground',
    'hideDock',
    'sidebarHidden',
    'showSourceHost',
    'progressLine',
    'openAtLogin',
    'watchClipboard',
    'telegramWatchClipboard',
    'clipboardTrack',
    'clipboardOnlyInBackground',
    'clipboardYoutube',
    'clipboardSpotify',
    'telegramSkipSame',
    'telegramSortByKind',
    'telegramGroupAlbums',
    'telegramTakeout',
    'telegramUseProxy',
    'askWhenFinished',
    'autoSyncFiles',
    'warnDuplicates',
    'browserIntegration',
    'browserCapture',
    'browserMenuDownload',
    'browserMenuScan',
    'showLogs',
    'showDebug'
  ] as const) {
    const value = flag(parsed[key])
    if (value !== undefined) prefs[key] = value
  }
  if (typeof parsed.historyLimit === 'number' && Number.isFinite(parsed.historyLimit)) {
    prefs.historyLimit = Math.min(5000, Math.max(50, Math.round(parsed.historyLimit)))
  }
  if (typeof parsed.stallTimeoutSec === 'number' && Number.isFinite(parsed.stallTimeoutSec)) {
    prefs.stallTimeoutSec = Math.min(120, Math.max(5, Math.round(parsed.stallTimeoutSec)))
  }
  for (const [key, most] of [
    ['telegramThreads', 16],
    ['telegramParallel', 8]
  ] as const) {
    const value = parsed[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      prefs[key] = Math.min(most, Math.max(1, Math.round(value)))
    }
  }
  const template = shortText(parsed.telegramTemplate)
  if (template !== undefined) prefs.telegramTemplate = template
  if (parsed.statusBar !== undefined) prefs.statusBar = sanitizeStatusBar(parsed.statusBar)
  if ((PROXY_MODES as readonly string[]).includes(parsed.proxyMode as string)) {
    prefs.proxyMode = parsed.proxyMode as AppPrefs['proxyMode']
  }
  for (const key of ['proxyHttp', 'proxyHttps', 'proxyFtp', 'proxySocks'] as const) {
    // Kept only if it is a proxy address: the text goes into Chromium's proxy rules.
    const value = shortText(parsed[key])
    if (value !== undefined && (value === '' || isProxyAddress(value))) prefs[key] = value
  }
  return prefs
}

/** Saved prefs over the defaults, so a missing field is the default. */
export function prefsOf(settings: AppSettings): ResolvedPrefs {
  const saved = sanitizePrefs(settings.prefs)
  return {
    ...DEFAULT_PREFS,
    ...saved,
    // Settings saved before the main switch existed: tracking was on when file links were.
    clipboardTrack: saved.clipboardTrack ?? saved.watchClipboard === true,
    // A part left out of what was saved stays as the default.
    statusBar: { ...DEFAULT_STATUS_BAR, ...saved.statusBar }
  }
}

let cached: { path: string; settings: AppSettings } | null = null
let inFlightLoad: { id: number; path: string; promise: Promise<AppSettings> } | null = null
let loadSeq = 0
let activeSaves = 0

export async function loadSettings(): Promise<AppSettings> {
  // Reading can fall back to defaults; only a save must not act on a failed read.
  try {
    const file = settingsPath()
    if (cached?.path === file && activeSaves === 0) return cached.settings
    if (inFlightLoad?.path === file) return inFlightLoad.promise

    const id = ++loadSeq
    const promise = (async () => {
      try {
        const loaded = sanitizeSettings(await readJson(file))
        if (activeSaves === 0 && settingsPath() === file) {
          cached = { path: file, settings: loaded }
        }
        return loaded
      } catch {
        return {}
      } finally {
        if (inFlightLoad?.id === id) inFlightLoad = null
      }
    })()
    inFlightLoad = { id, path: file, promise }
    return await promise
  } catch {
    return {}
  }
}

/** Merges `patch` over what's saved. */
export async function saveSettings(patch: unknown): Promise<void> {
  const file = settingsPath()
  activeSaves++
  cached = null
  inFlightLoad = null
  let saved: AppSettings | undefined
  try {
    await updateJson(file, (current) => {
      // Merged against what is on disk right now, so a save of one pref doesn't drop the others.
      const base = sanitizeSettings(current)
      const merged: Record<string, unknown> = {
        ...base,
        ...(isRecord(patch) ? patch : {})
      }
      if (isRecord(patch) && isRecord(patch.prefs)) {
        const prefs: Record<string, unknown> = { ...(base.prefs ?? {}), ...patch.prefs }
        if (isRecord(patch.prefs.statusBar)) {
          prefs.statusBar = { ...(base.prefs?.statusBar ?? {}), ...patch.prefs.statusBar }
        }
        merged.prefs = prefs
      }
      if (isRecord(patch) && patch.networkPreferences !== undefined) {
        merged.networkPreferences = keepSavedPasswords(
          patch.networkPreferences,
          base.networkPreferences ?? {}
        )
      }
      saved = sanitizeSettings(merged)
      if (saved.networkPreferences) {
        saved.networkPreferences = proxyPasswords.seal(saved.networkPreferences)
      }
      return saved
    })
    if (activeSaves === 1 && saved !== undefined && settingsPath() === file) {
      cached = { path: file, settings: saved }
    }
  } finally {
    activeSaves--
  }
}

/** Run once at start, before anything reads the settings (see vpnMigration). */
export async function migrateVpnDefault(): Promise<void> {
  const patch = vpnMigration(await loadSettings())
  if (patch) await saveSettings(patch)
}

/** Seals the proxy passwords an older version saved in the clear; any save does it too. */
export async function sealSavedPasswords(): Promise<void> {
  const { networkPreferences } = await loadSettings()
  if (hasClearPassword(networkPreferences)) await saveSettings({})
}

export async function loadThemeSource(): Promise<ThemeSource> {
  const { themeSource } = await loadSettings()
  // First run — follow whatever the OS appearance is right now rather than a fixed theme.
  return themeSource ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
}

/** Network names/colors lived in their own network-preferences.json up to 1.0.0-rc.8. Folds
 * that file into app-settings.json once, then deletes it (a corrupt one is just deleted). */
export async function migrateLegacyNetworkPreferences(): Promise<void> {
  const legacyPath = join(app.getPath('userData'), 'network-preferences.json')
  const legacy = await readJson(legacyPath)
  if (legacy !== undefined) {
    const file = settingsPath()
    cached = null
    inFlightLoad = null
    await updateJson(file, (current) => {
      const settings = sanitizeSettings(current)
      return settings.networkPreferences
        ? settings
        : { ...settings, networkPreferences: sanitizeNetworkPreferences(legacy) }
    })
  }
  await rm(legacyPath, { force: true })
}
