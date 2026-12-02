// Lightning on open.spotify.com: a "Download with Lightning" button on track, album and playlist
// pages, a select mode (a checkbox on each track row and a sticky "N selected · Download" bar), and a
// small icon on each row that downloads just that track. Everything is sent through the background
// script to Lightning's Spotify section (POST /v1/spotify); the answer comes back as a toast.
// Spotify is a single-page app: a MutationObserver (300 ms debounce) follows its navigation.
;(() => {
  if (window.__lightningSpotify) return
  window.__lightningSpotify = true

  // ---- The selector table. Spotify's markup changes now and then: a fix is a line in this table. ----
  // Verified against the web player's own code: tracklist-row, internal-track-link, entityTitle, and
  // the tracklist test ids (playlist-tracklist, album-tracklist, track-list, ...). action-bar-row is
  // the play/follow row under the page header.
  const SEL = {
    // Where the header button goes (the row with Play, Follow, More). Falls back to a floating pill.
    actionBar: '[data-testid="action-bar-row"]',
    // One track row. The first selector that finds rows wins; the main view only, never the queue.
    rows: [
      'main [data-testid="tracklist-row"]',
      '[data-testid="tracklist-row"]',
      'main [data-testid$="-tracklist"] [role="row"]',
      'main [data-testid="track-list"] [role="row"]'
    ],
    // The link inside a row that carries the track's id.
    trackLink: 'a[href*="/track/"]',
    // The page title, and the block around it that may say "37 songs".
    title: '[data-testid="entityTitle"]',
    titleBlock: 'section, header'
  }
  const TRACK_PATH = /\/track\/([A-Za-z0-9]{10,32})/
  const DEBOUNCE_MS = 300

  const api = typeof browser !== 'undefined' ? browser : chrome
  const I18N = self.LightningI18n
  const kit = self.LightningKit
  const SPOT = self.LightningSpotify

  let lang = I18N.pick('', api.i18n?.getUILanguage?.() || navigator.language)
  const t = (key, vars) => I18N.t(lang, key, vars)
  const dir = () => I18N.dir(lang)
  let theme = ''

  const selected = new Map() // track id -> title
  let active = false
  let lastRoute = null
  let timer = 0
  let busy = false

  let headerGroup = null // { host, download, select }
  let pill = null // the floating fallback
  let selectBar = null

  // Styles for the page's own elements (row positions, the hover icon). A constructed stylesheet is
  // used because a page's Content-Security-Policy can block an inline <style>.
  const PAGE_CSS = `
    [data-lightning-row] { position: relative; }
    [data-lightning-row] > .lightning-row-box { position: absolute; inset-inline-start: 4px; top: 50%; transform: translateY(-50%); z-index: 5; }
    [data-lightning-row] > .lightning-row-dl { position: absolute; inset-inline-end: 84px; top: 50%; transform: translateY(-50%); z-index: 5; opacity: 0; transition: opacity 120ms; }
    [data-lightning-row]:hover > .lightning-row-dl, [data-lightning-row]:focus-within > .lightning-row-dl { opacity: 1; }
    .lightning-select-on [data-lightning-row][data-lightning-picked] { outline: 2px solid ${kit.accent('spotify')}; outline-offset: -2px; border-radius: 4px; }
  `
  kit.pageStyle(PAGE_CSS)

  // ---- Language and theme (Lightning's, kept in storage by the background script) ----
  function restyle() {
    for (const host of document.querySelectorAll('lightning-ui')) {
      host.dir = dir()
      if (theme) host.setAttribute('data-theme', theme)
      else host.removeAttribute('data-theme')
    }
    relabel()
  }
  const relang = (saved) => {
    lang = I18N.pick(saved, api.i18n?.getUILanguage?.() || navigator.language)
    restyle()
  }
  api.storage.local
    .get({ lang: '', theme: '' })
    .then((v) => {
      theme = v.theme
      relang(v.lang)
    })
    .catch(() => {})
  api.storage.onChanged?.addListener((changes) => {
    if (changes.theme) theme = changes.theme.newValue || ''
    if (changes.lang) relang(changes.lang.newValue)
    else if (changes.theme) restyle()
  })

  // ---- Talking to Lightning ----
  async function send(payload) {
    if (!api.runtime?.id) return { result: 'error', message: t('sp_fail') }
    try {
      return (await api.runtime.sendMessage({ type: 'spotify-send', ...payload })) || {}
    } catch {
      return { result: 'error', message: t('sp_fail') }
    }
  }

  function say(reply) {
    const ok = reply?.result === 'ok'
    kit.toast({
      text: reply?.message || (ok ? t('sp_opened') : t('sp_fail')),
      kind: ok ? 'ok' : 'error',
      site: 'spotify',
      dir: dir(),
      theme
    })
    return ok
  }

  const route = () => SPOT.parse(location.href)

  /** The track id a row stands for, with its title; null for a row with no track link (a header row). */
  function trackOf(row) {
    const link = row.querySelector(SEL.trackLink)
    const id = link?.getAttribute('href')?.match(TRACK_PATH)?.[1]
    return id ? { id, title: (link.textContent || '').trim() } : null
  }

  function rows() {
    for (const selector of SEL.rows) {
      const found = [...document.querySelectorAll(selector)]
      if (found.length > 0) return found
    }
    return []
  }

  /** How many tracks the page says it has ("37 songs"), or null when it does not say. */
  function trackCount() {
    const block = document.querySelector(SEL.title)?.closest(SEL.titleBlock)
    const match = (block?.textContent || '').match(/(\d[\d,.٬\s]*)\s*(?:songs?|tracks?)\b/i)
    const n = match ? Number(match[1].replace(/\D/g, '')) : 0
    return n > 0 ? n : null
  }

  // ---- The header button (and the Select button beside it) ----
  function buildHeader() {
    const download = kit.button({
      variant: 'primary',
      icon: 'bolt',
      onClick: async (_event, el) => {
        const current = route()
        if (!current) return
        el.setBusy(true)
        const ok = say(await send({ url: current.url }))
        el.flash(ok ? 'ok' : 'error')
      }
    })
    const select = kit.button({ variant: 'secondary', onClick: () => setActive(!active) })
    select.setAttribute('aria-pressed', 'false')
    const group = kit.floating({
      id: 'lightning-spotify-header',
      site: 'spotify',
      dir: dir(),
      inline: true
    })
    group.wrap.style.gap = '8px'
    group.wrap.append(download, select)
    group.host.style.cssText =
      'display:inline-flex;align-items:center;margin-inline-start:12px;vertical-align:middle'
    headerGroup = { host: group.host, download, select }
    relabel()
  }

  function buildPill() {
    const download = kit.button({
      variant: 'primary',
      icon: 'bolt',
      onClick: async (_event, el) => {
        const current = route()
        if (!current) return
        el.setBusy(true)
        const ok = say(await send({ url: current.url }))
        el.flash(ok ? 'ok' : 'error')
      }
    })
    const floating = kit.floating({
      id: 'lightning-spotify-pill',
      site: 'spotify',
      dir: dir(),
      button: download
    })
    pill = { host: floating.host, download }
    relabel()
  }

  function relabel() {
    const current = route()
    headerGroup?.download.setLabel(t('sp_btn'))
    pill?.download.setLabel(t('sp_btn'))
    if (headerGroup) {
      headerGroup.select.setLabel(active ? t('sp_select_off') : t('sp_select_on'))
      headerGroup.select.setAttribute('aria-pressed', String(active))
      // Tracks can be picked on a playlist or an album, not on a single track's page.
      headerGroup.select.hidden = current?.kind === 'track' || !current
    }
    if (selectBar) relabelBar()
  }

  /** Puts the header button where it belongs: in Spotify's action row, else a floating pill. */
  function mountHeader() {
    const bar = document.querySelector(SEL.actionBar)
    if (bar) {
      pill?.host.remove()
      pill = null
      if (!headerGroup) buildHeader()
      if (headerGroup.host.parentElement !== bar) bar.append(headerGroup.host)
    } else {
      headerGroup?.host.remove()
      headerGroup = null
      if (!pill) buildPill()
      if (!pill.host.isConnected) document.documentElement.append(pill.host)
    }
  }

  function unmountAll() {
    headerGroup?.host.remove()
    headerGroup = null
    pill?.host.remove()
    pill = null
    if (active) setActive(false)
    for (const row of document.querySelectorAll('[data-lightning-row]')) undecorate(row)
  }

  // ---- Rows: a checkbox in select mode, a hover icon always ----
  function undecorate(row) {
    row
      .querySelectorAll(':scope > .lightning-row-box, :scope > .lightning-row-dl')
      .forEach((n) => n.remove())
    row.removeAttribute('data-lightning-row')
    row.removeAttribute('data-lightning-picked')
  }

  function decorate() {
    const current = route()
    if (!current || current.kind === 'track') return
    for (const row of rows()) {
      const track = trackOf(row)
      if (!track) continue
      // Spotify reuses a row element for another track while scrolling: start over for the new one.
      if (row.dataset.lightningRow !== track.id) {
        undecorate(row)
        row.dataset.lightningRow = track.id
      }
      if (!row.querySelector(':scope > .lightning-row-dl')) {
        const button = kit.button({
          variant: 'ghost',
          icon: 'bolt',
          title: t('sp_row'),
          onClick: async (_event, el) => {
            el.setBusy(true)
            const ok = say(await send({ url: `https://open.spotify.com/track/${track.id}` }))
            el.flash(ok ? 'ok' : 'error')
          }
        })
        button.setAttribute('aria-label', t('sp_row'))
        const holder = kit.floating({ site: 'spotify', dir: dir(), inline: true, button })
        holder.host.classList.add('lightning-row-dl')
        stopRowEvents(holder.host)
        row.append(holder.host)
      }
      const box = row.querySelector(':scope > .lightning-row-box')
      if (active && !box) {
        const checkbox = kit.checkbox({
          label: t('sp_row_aria', { t: track.title || t('sp_track') }),
          checked: selected.has(track.id),
          site: 'spotify',
          dir: dir(),
          onToggle: (on) => toggle(track, on)
        })
        checkbox.host.classList.add('lightning-row-box')
        checkbox.host.setAttribute('data-lightning-box', track.id)
        stopRowEvents(checkbox.host)
        row.append(checkbox.host)
      } else if (!active && box) box.remove()
      else if (box) box.setAttribute('aria-checked', String(selected.has(track.id)))
      row.toggleAttribute('data-lightning-picked', active && selected.has(track.id))
    }
  }

  /** Spotify acts on a press, a double click or a context menu on a row: ours must not reach it. */
  function stopRowEvents(host) {
    for (const type of ['pointerdown', 'mousedown', 'dblclick', 'contextmenu'])
      host.addEventListener(type, (event) => event.stopPropagation())
  }

  function toggle(track, on) {
    if (on) selected.set(track.id, track.title)
    else selected.delete(track.id)
    decorate()
    updateBar()
  }

  // ---- Select mode and its bar ----
  function setActive(on) {
    if (on === active) return
    if (on && (!route() || route().kind === 'track')) return
    active = on
    document.documentElement.classList.toggle('lightning-select-on', on)
    if (on) mountBar()
    else {
      unmountBar()
      selected.clear()
      for (const row of document.querySelectorAll('[data-lightning-row]')) {
        row.querySelector(':scope > .lightning-row-box')?.remove()
        row.removeAttribute('data-lightning-picked')
      }
    }
    decorate()
    relabel()
    updateBar()
  }

  function mountBar() {
    if (selectBar) return
    const bar = kit.bar({ id: 'lightning-spotify-bar', site: 'spotify', dir: dir() })
    const all = kit.button({ variant: 'ghost', onClick: selectAllLoaded })
    const clear = kit.button({ variant: 'ghost', onClick: clearSelection })
    const download = kit.button({ variant: 'primary', icon: 'bolt', onClick: sendSelected })
    const done = kit.button({ variant: 'ghost', onClick: () => setActive(false) })
    bar.actions.append(all, clear, download, done)
    selectBar = { ...bar, all, clear, download, done }
    if (theme) bar.setTheme(theme)
    document.documentElement.append(bar.host)
    relabelBar()
  }

  function unmountBar() {
    selectBar?.remove()
    selectBar = null
  }

  function relabelBar() {
    selectBar.all.setLabel(t('sp_all'))
    selectBar.clear.setLabel(t('sp_clear'))
    selectBar.done.setLabel(t('sp_select_off'))
    selectBar.host.dir = dir()
    updateBar()
  }

  function updateBar() {
    if (!selectBar) return
    const count = selected.size
    const text = count === 0 ? t('sp_none') : t('sp_n', { n: count })
    if (selectBar.count.textContent !== text) selectBar.count.textContent = text
    selectBar.download.setLabel(count > 0 ? t('sp_dl_n', { n: count }) : t('sp_dl'))
    selectBar.download.disabled = count === 0 || busy
    selectBar.clear.disabled = count === 0 || busy
    selectBar.all.disabled = busy
  }

  function selectAllLoaded() {
    for (const row of rows()) {
      const track = trackOf(row)
      if (track) selected.set(track.id, track.title)
    }
    decorate()
    updateBar()
  }

  function clearSelection() {
    selected.clear()
    decorate()
    updateBar()
  }

  async function sendSelected() {
    const current = route()
    if (!current || selected.size === 0 || busy) return
    busy = true
    selectBar.download.setBusy(true)
    updateBar()
    const reply = await send({ url: current.url, trackIds: [...selected.keys()] })
    busy = false
    selectBar?.download.setBusy(false)
    if (say(reply)) {
      selected.clear()
      decorate()
    }
    updateBar()
  }

  // Esc clears the picks, then leaves select mode. Not while typing in a field.
  document.addEventListener('keydown', (event) => {
    if (!active || event.key !== 'Escape') return
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, [contenteditable="true"]')
    )
      return
    if (selected.size > 0) clearSelection()
    else setActive(false)
  })

  // ---- Following the single-page app ----
  function sync() {
    timer = 0
    if (!api.runtime?.id) return observer.disconnect()
    const current = route()
    if (!current) {
      lastRoute = null
      unmountAll()
      return
    }
    // Another page: its rows are not the ones that were picked.
    if (!lastRoute || lastRoute.url !== current.url) {
      if (active) setActive(false)
      selected.clear()
      lastRoute = current
    }
    mountHeader()
    relabel()
    decorate()
  }

  const ours = (node) => {
    const element = node instanceof Element ? node : node.parentElement
    return !!element?.closest('lightning-ui, .lightning-row-box, .lightning-row-dl')
  }
  const observer = new MutationObserver((records) => {
    if (
      records.every(
        (record) =>
          ours(record.target) && [...record.addedNodes, ...record.removedNodes].every(ours)
      )
    )
      return
    clearTimeout(timer)
    timer = setTimeout(sync, DEBOUNCE_MS)
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
  // Spotify changes pages with the History API, which a mutation observer alone may see late.
  window.addEventListener('popstate', () => {
    clearTimeout(timer)
    timer = setTimeout(sync, DEBOUNCE_MS)
  })

  // The popup and the background can turn select mode on and ask what the page is.
  api.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type === 'spotify-select') {
      sync()
      setActive(message.on === undefined ? !active : message.on)
      respond({ active })
      return false
    }
    if (message?.type === 'spotify-page-info') {
      const current = route()
      respond({
        kind: current?.kind ?? null,
        url: current?.url ?? null,
        count: trackCount(),
        active,
        selected: selected.size
      })
      return false
    }
    return false
  })

  // The first pass does not wait for a mutation: the page may already be drawn.
  sync()
})()
