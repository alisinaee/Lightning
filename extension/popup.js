// The popup: the connection chip, a "This page" card that adapts to the site, the YouTube sign-in,
// and the last jobs in Lightning. The options moved to options.html (opened from the gear).
// Every action shows something within one frame (a spinner on its button), then a check or a cross,
// and its answer in a live region. Work happens in background.js, so closing the popup loses nothing.
const api = typeof browser !== 'undefined' ? browser : chrome
const $ = (id) => document.getElementById(id)
const I18N = window.LightningI18n
const SPOT = window.LightningSpotify

let lang = I18N.pick('', api.i18n?.getUILanguage?.() || navigator.language)
let state = 'checking' // checking | down | unpaired | badkey | ok
let version = null
let activeTab = null
let signInAt = 0
let spotifyInfo = null // what the Spotify page script said about its page
let recentTimer = 0

const t = (key, vars) => I18N.t(lang, key, vars)
const send = (message) => api.runtime.sendMessage(message)

// ---- Texts, direction, theme ----

/** Writes every translated text and sets the page direction (Persian reads right to left). */
function applyLang() {
  document.documentElement.lang = lang
  document.documentElement.dir = I18N.dir(lang)
  for (const node of document.querySelectorAll('[data-i18n]'))
    node.textContent = t(node.dataset.i18n)
  for (const node of document.querySelectorAll('[data-i18n-ph]'))
    node.placeholder = t(node.dataset.i18nPh)
  for (const node of document.querySelectorAll('[data-i18n-label]')) {
    node.setAttribute('aria-label', t(node.dataset.i18nLabel))
    node.title = t(node.dataset.i18nLabel)
  }
  renderConnection()
  renderPage()
  renderSignIn()
}

/** Lightning's theme when it told us, else the browser's (tokens.css follows prefers-color-scheme). */
function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
  else delete document.documentElement.dataset.theme
}

// ---- Which page the tab is ----

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** 'youtube' | 'tiktok' | 'spotify' | 'web' | 'none' (a browser page, a new tab). */
function siteOf(url) {
  if (!/^https?:\/\//i.test(url || '')) return 'none'
  const host = hostOf(url)
  if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com'))
    return 'youtube'
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok'
  if (host === 'open.spotify.com') return 'spotify'
  return 'web'
}

/** Whether the page is one video (a watch page, a Short, a TikTok video), not a list. */
function isVideoPage(url) {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    if (host === 'youtu.be') return u.pathname.length > 1
    if (siteOf(url) === 'youtube')
      return (
        (u.pathname === '/watch' && !!u.searchParams.get('v')) || u.pathname.startsWith('/shorts/')
      )
    return /\/video\/\d+/.test(u.pathname)
  } catch {
    return false
  }
}

// ---- Actions with feedback ----

function showMessage(node, text, kind) {
  node.textContent = text || ''
  node.hidden = !text
  if (kind) node.dataset.kind = kind
  else delete node.dataset.kind
}

/** Runs an action on a button: the spinner shows at once, then a check or a cross. `task` resolves
 * { result: 'ok' | …, message } (or { ok: true }). Resolves true on success. */
async function run(button, task, messageNode = $('page-msg')) {
  if (button.getAttribute('aria-busy') === 'true') return false
  button.setAttribute('aria-busy', 'true')
  button.removeAttribute('data-state')
  showMessage(messageNode, '')
  let reply
  try {
    reply = await task()
  } catch {
    reply = { result: 'error', message: t('p_fail') }
  }
  const ok = reply?.result === 'ok' || reply?.ok === true
  button.removeAttribute('aria-busy')
  button.dataset.state = ok ? 'ok' : 'error'
  setTimeout(() => button.removeAttribute('data-state'), 2000)
  showMessage(messageNode, reply?.message || (ok ? '' : t('p_fail')), ok ? 'ok' : 'bad')
  return ok
}

/** A big action row for the "This page" card. */
function action({ id, title, sub, primary = false, disabled = false, onClick }) {
  const button = document.createElement('button')
  button.type = 'button'
  button.id = id
  button.className = primary ? 'action primary' : 'action'
  button.disabled = disabled
  const text = document.createElement('span')
  text.className = 'a-text'
  const name = document.createElement('span')
  name.className = 'a-title'
  name.textContent = title
  text.append(name)
  if (sub) {
    const line = document.createElement('span')
    line.className = 'a-sub'
    line.textContent = sub
    text.append(line)
  }
  const mark = document.createElement('span')
  mark.className = 'a-state'
  mark.setAttribute('aria-hidden', 'true')
  const spin = document.createElement('span')
  spin.className = 'spin'
  mark.append(spin)
  button.append(text, mark)
  button.addEventListener('click', onClick)
  return button
}

// ---- Connection ----

function renderConnection() {
  const chip = $('chip')
  chip.dataset.state = state
  const label = {
    checking: t('c_checking'),
    ok: version ? t('c_ok_v', { v: version }) : t('c_ok'),
    down: t('c_down'),
    unpaired: t('c_unpaired'),
    badkey: t('c_badkey')
  }[state]
  $('chip-text').textContent = label
  chip.title = label
  $('ver').textContent = `v${api.runtime.getManifest().version}`

  const show = state === 'down' || state === 'unpaired' || state === 'badkey'
  $('conn').hidden = !show
  if (!show) return
  const [title, hint] = {
    down: ['down_t', 'down_h'],
    unpaired: ['unpaired_t', 'unpaired_h'],
    badkey: ['badkey_t', 'badkey_h']
  }[state]
  $('conn-title').textContent = t(title)
  $('conn-hint').textContent = t(hint)
  $('open').hidden = state !== 'down'
  $('pair').hidden = state === 'down'
  $('retry').hidden = false
  // The second button: check again (closed) or type the key by hand (not paired).
  $('retry-text').textContent = state === 'down' ? t('retry') : t('manual')
}

/** Asks the background what it finds; the check pairs from pairing.json first. */
async function refresh() {
  state = 'checking'
  renderConnection()
  const info = (await send({ type: 'status' })) || {}
  version = info.version || null
  if (!info.port) {
    state = 'down'
  } else if (!info.paired) {
    state = 'unpaired'
  } else {
    const { result } = (await send({ type: 'test' })) || {}
    state = result === 'key' ? 'badkey' : result === 'ok' ? 'ok' : 'down'
  }
  // Lightning's language wins over the browser's once it has told us (see /v1/config).
  const stored = await api.storage.local.get({ lang: '', theme: '' })
  lang = I18N.pick(info.language || stored.lang, api.i18n?.getUILanguage?.() || navigator.language)
  applyTheme(stored.theme)
  applyLang()
  // A different extension version in Lightning's folder than the one running here: reload it.
  const running = api.runtime.getManifest().version
  $('update').hidden = !(info.bundledVersion && info.bundledVersion !== running)
  await loadRecent()
  await renderVideos()
}

$('chip').addEventListener('click', () => refresh())

$('open').addEventListener('click', (event) =>
  run(
    event.currentTarget,
    async () => {
      // Starts Lightning when it is closed (the browser asks once to open it), then checks again.
      await send({ type: 'launch' }).catch(() => {})
      await refresh()
      return { ok: state === 'ok' }
    },
    $('conn-msg')
  )
)

$('pair').addEventListener('click', (event) =>
  run(
    event.currentTarget,
    async () => {
      const { changed } = (await send({ type: 'repair' })) || {}
      if (changed) {
        await refresh()
        return { ok: state === 'ok' }
      }
      return { ok: false, message: t('repair_none') }
    },
    $('conn-msg')
  )
)

$('retry').addEventListener('click', (event) => {
  if (state === 'down')
    return run(
      event.currentTarget,
      async () => (await refresh(), { ok: state === 'ok' }),
      $('conn-msg')
    )
  api.runtime.openOptionsPage()
})

$('gear').addEventListener('click', () => {
  api.runtime.openOptionsPage()
  window.close()
})

$('enabled').addEventListener('change', () =>
  api.storage.local.set({ enabled: $('enabled').checked })
)

// ---- The "This page" card ----

function renderPage() {
  const site = siteOf(activeTab?.url)
  document.body.dataset.site = ['youtube', 'tiktok', 'spotify'].includes(site) ? site : ''
  const list = $('page-actions')
  const connected = state === 'ok'
  list.textContent = ''
  showMessage($('page-hint'), '')
  const url = activeTab?.url
  const rows = []

  if (site === 'youtube' || site === 'tiktok') {
    if (isVideoPage(url)) {
      rows.push(
        action({
          id: 'dl-video',
          title: t('pg_dl_video'),
          sub: t('pg_dl_video_h'),
          primary: true,
          onClick: (event) =>
            run(event.currentTarget, () =>
              send({ type: 'page-download', pageUrl: url, title: activeTab.title })
            )
        })
      )
    } else {
      showMessage($('page-hint'), t('pg_yt_hint'))
    }
    rows.push(
      action({
        id: 'yt',
        title: t('yt_toggle'),
        sub: t('pg_sel_h'),
        disabled: !connected,
        onClick: (event) =>
          run(event.currentTarget, async () => {
            await send({ type: 'youtube-select-tab', tabId: activeTab.id })
            window.close()
            return { ok: true }
          })
      })
    )
  } else if (site === 'spotify') {
    const ref = SPOT.parse(url)
    if (ref) {
      const count = spotifyInfo?.count
      rows.push(
        action({
          id: 'sp-dl',
          title: t(`sp_dl_${ref.kind}`),
          sub: count ? t('sp_count', { n: count }) : t('sp_dl_h'),
          primary: true,
          onClick: (event) =>
            run(event.currentTarget, () => send({ type: 'spotify-send', url: ref.url }))
        })
      )
      if (ref.kind !== 'track') {
        rows.push(
          action({
            id: 'sp-select',
            title: t('sp_select'),
            sub: t('sp_select_h'),
            disabled: !connected,
            onClick: (event) =>
              run(event.currentTarget, async () => {
                await send({ type: 'spotify-select-tab', tabId: activeTab.id })
                window.close()
                return { ok: true }
              })
          })
        )
      }
    } else {
      showMessage($('page-hint'), t('sp_none_page'))
    }
  } else if (site === 'none') {
    showMessage($('page-hint'), t('pg_none'))
  }

  if (site !== 'none') {
    if (site === 'web') {
      rows.push(
        action({
          id: 'find',
          title: t('find_media'),
          sub: t('find_media_h'),
          onClick: (event) =>
            run(event.currentTarget, () =>
              send({ type: 'video-find', pageUrl: url, title: activeTab.title })
            )
        })
      )
    }
    rows.push(
      action({
        id: 'scan',
        title: t('scan'),
        sub: t('pg_scan_h'),
        disabled: !connected,
        onClick: (event) =>
          run(event.currentTarget, async () => {
            await send({ type: 'scan-page', tabId: activeTab.id })
            window.close()
            return { ok: true }
          })
      })
    )
  }
  list.append(...rows)
}

/** The videos and files the page's responses carried, each with its Download button. */
async function renderVideos() {
  const card = $('videos-card')
  if (siteOf(activeTab?.url) === 'none') {
    card.hidden = true
    return
  }
  const { videos = [] } = (await send({ type: 'videos', tabId: activeTab.id })) || {}
  const list = $('video-list')
  list.textContent = ''
  for (const entry of videos) {
    const row = document.createElement('li')
    row.className = 'video-row'
    const text = document.createElement('span')
    text.className = 'video-text'
    const name = document.createElement('span')
    name.className = 'video-name'
    name.textContent = entry.name
    name.title = entry.name
    const meta = document.createElement('span')
    meta.className = 'video-meta'
    meta.textContent = entry.size ? `${entry.format} · ${formatSize(entry.size)}` : entry.format
    text.append(name, meta)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn'
    button.textContent = t('v_download')
    button.addEventListener('click', () =>
      run(button, () =>
        send({ type: 'video-send', entry, pageUrl: activeTab.url, title: activeTab.title })
      )
    )
    row.append(text, button)
    list.append(row)
  }
  // Only the generic web pages say "nothing yet": on a YouTube or Spotify page the list is not the point.
  $('videos-none').hidden = videos.length > 0 || siteOf(activeTab.url) !== 'web'
  card.hidden = videos.length === 0 && siteOf(activeTab.url) !== 'web'
}

function formatSize(bytes) {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

// ---- Sign-in card ----

function ago(then) {
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60000))
  if (minutes < 1) return t('ago_now')
  if (minutes < 60) return t('ago_min', { n: minutes })
  if (minutes < 1440) return t('ago_h', { n: Math.round(minutes / 60) })
  return t('ago_d', { n: Math.round(minutes / 1440) })
}

function renderSignIn() {
  $('signin-when').textContent = signInAt ? t('si_saved', { ago: ago(signInAt) }) : t('si_never')
  $('signin-send').disabled = state !== 'ok'
}

$('signin-send').addEventListener('click', (event) =>
  run(
    event.currentTarget,
    async () => {
      const reply = (await send({ type: 'youtube-sign-in' })) || {}
      if (!reply.signedIn) return { ok: false, message: t('si_fail') }
      if (!reply.sent) return { ok: false, message: t('p_fail') }
      signInAt = Date.now()
      renderSignIn()
      return { ok: true, message: t('si_ok') }
    },
    $('signin-msg')
  )
)

// ---- Recent jobs ----

const KIND_LABEL = { download: '', youtube: 'YouTube', telegram: 'Telegram', spotify: 'Spotify' }

async function loadRecent() {
  clearTimeout(recentTimer)
  const card = $('recent')
  if (state !== 'ok') {
    card.hidden = true
    return
  }
  const reply = (await send({ type: 'activity' })) || {}
  // An older Lightning has no route for it: the card stays hidden.
  if (reply.result !== 'ok') {
    card.hidden = true
    return
  }
  const list = $('recent-list')
  list.textContent = ''
  for (const job of reply.jobs) {
    const item = document.createElement('li')
    item.className = 'job'
    item.dataset.status = job.status
    const top = document.createElement('div')
    top.className = 'job-top'
    const title = document.createElement('span')
    title.className = 'job-title'
    title.textContent = job.title
    title.title = job.title
    const meta = document.createElement('span')
    meta.className = 'job-meta'
    const parts = []
    if (KIND_LABEL[job.kind]) parts.push(KIND_LABEL[job.kind])
    if (job.total) parts.push(t('rc_of', { done: job.done ?? 0, total: job.total }))
    else parts.push(job.status)
    meta.textContent = parts.join(' · ')
    top.append(title, meta)
    const bar = document.createElement('div')
    bar.className = 'job-bar'
    bar.setAttribute('role', 'progressbar')
    bar.setAttribute('aria-label', job.title)
    const percent = Math.round(Math.max(0, Math.min(1, job.progress || 0)) * 100)
    bar.setAttribute('aria-valuenow', String(percent))
    bar.setAttribute('aria-valuemin', '0')
    bar.setAttribute('aria-valuemax', '100')
    const fill = document.createElement('span')
    fill.style.width = `${percent}%`
    bar.append(fill)
    item.append(top, bar)
    // Opens Lightning on this job.
    item.tabIndex = 0
    item.setAttribute('role', 'button')
    const open = () => void send({ type: 'focus-job', kind: job.kind, id: job.id })
    item.addEventListener('click', open)
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        open()
      }
    })
    list.append(item)
  }
  $('recent-none').hidden = reply.jobs.length > 0
  card.hidden = false
  // Live while the popup is open.
  recentTimer = setTimeout(loadRecent, 3000)
}

// ---- Start ----

async function start() {
  const stored = await api.storage.local.get({
    lang: '',
    theme: '',
    enabled: true,
    signInAt: 0,
    updatedTo: ''
  })
  lang = I18N.pick(stored.lang, api.i18n?.getUILanguage?.() || navigator.language)
  signInAt = stored.signInAt
  $('enabled').checked = stored.enabled
  applyTheme(stored.theme)
  try {
    ;[activeTab] = await api.tabs.query({ active: true, currentWindow: true })
  } catch {
    activeTab = null
  }
  applyLang()
  // "Updated to 1.1.0", once, after the extension was reloaded with a newer version.
  const running = api.runtime.getManifest().version
  if (stored.updatedTo && stored.updatedTo === running) {
    showMessage($('toast'), t('upd_toast', { v: running }))
    setTimeout(() => ($('toast').hidden = true), 6000)
    api.storage.local.set({ updatedTo: '' })
  }
  // The Spotify page script knows how many tracks the page has.
  if (siteOf(activeTab?.url) === 'spotify' && activeTab?.id != null) {
    try {
      spotifyInfo = await api.tabs.sendMessage(activeTab.id, { type: 'spotify-page-info' })
    } catch {
      spotifyInfo = null
    }
    renderPage()
  }
  await refresh()
}
start()
