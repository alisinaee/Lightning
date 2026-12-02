// Lightning's video select mode: a checkbox on each video card, and one button that sends
// every ticked video to the desktop app's video downloader. Runs on YouTube and TikTok pages.
;(() => {
  if (window.__lightningSelect) return
  window.__lightningSelect = true

  const api = typeof browser !== 'undefined' ? browser : chrome

  // Texts in Lightning's language (kept in storage by the background script), else the browser's.
  const I18N = self.LightningI18n
  // The on-page UI (bar, toggle, checkboxes, toast) is built with ui-kit.js: a Shadow DOM in Lightning's
  // own tokens, with the accent of the site (YouTube red, TikTok pink).
  const kit = self.LightningKit
  const TIKTOK = /(^|\.)tiktok\.com$/i.test(location.hostname)
  const SITE = TIKTOK ? 'tiktok' : 'youtube'
  let theme = ''
  let lang = I18N.pick('', api.i18n?.getUILanguage?.() || navigator.language)
  const t = (key, vars) => I18N.t(lang, key, vars)
  /** Direction and theme of every piece of Lightning UI on the page (its language and its theme). */
  const restyle = () => {
    for (const host of document.querySelectorAll('lightning-ui')) {
      host.dir = I18N.dir(lang)
      if (theme) host.setAttribute('data-theme', theme)
      else host.removeAttribute('data-theme')
    }
  }
  const relang = (saved) => {
    lang = I18N.pick(saved, api.i18n?.getUILanguage?.() || navigator.language)
    restyle()
    if (bar || toggleButton) {
      syncToggle()
      relabelBar()
    }
  }
  api.storage.local
    .get({ lang: '', theme: '' })
    .then((v) => {
      theme = v.theme
      relang(v.lang)
    })
    .catch(() => {})
  api.storage.onChanged?.addListener((changes) => {
    if (changes.theme) {
      theme = changes.theme.newValue || ''
      restyle()
    }
    if (changes.lang) relang(changes.lang.newValue)
  })

  // Lightning's "Get sign-in from browser" button opens youtube.com#lightning-sign-in: hand the
  // browser's YouTube sign-in to the app, say so on the page, and drop the hash.
  if (location.hostname === 'www.youtube.com' && location.hash === '#lightning-sign-in') {
    history.replaceState(null, '', location.pathname + location.search)
    const toast = (text) =>
      kit.toast({ text, kind: 'info', ms: 8000, site: 'youtube', dir: I18N.dir(lang), theme })
    api.runtime
      .sendMessage({ type: 'youtube-sign-in' })
      .then((reply) => toast(t(reply?.signedIn && reply.sent ? 'signin_ok' : 'signin_none')))
      .catch(() => toast(t('signin_none')))
  }

  // Styles for the page's own elements: where the checkbox sits, the picked outline, the cards' cursor.
  const STYLE = `
    .lightning-box { position: absolute; top: 8px; inset-inline-start: 8px; z-index: 2000; }
    .lightning-select-on [data-lightning-card] { cursor: pointer; }
    /* The preview that plays on hover is laid over the card, outside it, and would take the click. */
    .lightning-select-on ytd-video-preview, .lightning-select-on #video-preview {
      display: none !important;
    }
    .lightning-picked { outline: 3px solid ${kit.accent(SITE)}; outline-offset: 2px; border-radius: 10px; }
  `
  // A copy left by an earlier load of the extension no longer answers: its controls are replaced.
  document.documentElement.classList.remove('lightning-select-on')
  for (const old of document.querySelectorAll(
    '#lightning-select-bar, #lightning-select-toggle, [data-lightning-box], .lightning-box'
  ))
    old.remove()
  for (const card of document.querySelectorAll('[data-lightning-card]')) {
    card.classList.remove('lightning-picked')
    card.removeAttribute('data-lightning-card')
  }
  kit.pageStyle(STYLE)

  // TikTok lists its videos as links to /@user/video/<id>, in grids that change markup often.
  const TIKTOK_LINK = 'a[href*="/video/"]'
  const TIKTOK_PATH = /^\/@([^/]+)\/video\/(\d+)/

  /** The TikTok video an address points to, or null. */
  function tiktokVideo(href) {
    let url
    try {
      url = new URL(href, location.href)
    } catch {
      return null
    }
    const match = url.pathname.match(TIKTOK_PATH)
    if (!match) return null
    return { id: match[2], url: `https://www.tiktok.com/@${match[1]}/video/${match[2]}` }
  }

  /** A TikTok card: the grid item around a video link, or the link itself. */
  function tiktokCards() {
    const found = new Set()
    for (const link of document.querySelectorAll(TIKTOK_LINK)) {
      if (!tiktokVideo(link.getAttribute('href') || '')) continue
      // Only links that show a picture are cards; a caption or a comment's link is not.
      if (!link.querySelector('img, picture, video') && !link.closest('[data-e2e$="-item"]'))
        continue
      found.add(link.closest('[data-e2e$="-item"]') || link)
    }
    return [...found]
  }

  // The card types YouTube uses for videos in its lists, grids and search results.
  const CARD =
    'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ' +
    'ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ' +
    'ytd-reel-item-renderer, ytm-video-with-context-renderer, ytm-rich-item-renderer, ' +
    'ytm-compact-video-renderer, ytm-playlist-video-renderer'
  // Newer cards (channel pages, some search results) are yt-lockup-view-model with no #thumbnail id.
  const LOOSE =
    'yt-lockup-view-model, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2'
  const THUMB = '#thumbnail, yt-thumbnail-view-model'
  const LINK =
    'a#thumbnail[href], a#video-title[href], a#video-title-link[href], ' +
    'a[class*="ContentImage"][href], a[class*="TitleLink"][href], a[href*="/watch?v="][href], a[href*="/shorts/"][href]'

  /** Every video card on the page: the classic renderers, then newer lockups not already inside one. */
  function cardsOnPage() {
    if (TIKTOK) return tiktokCards()
    const found = [...document.querySelectorAll(CARD)]
    // A shelf or a playlist wraps other cards: only the inner ones are videos.
    for (let i = found.length - 1; i >= 0; i -= 1) {
      if (found[i].querySelector(CARD)) found.splice(i, 1)
    }
    for (const lockup of document.querySelectorAll(LOOSE)) {
      if (!lockup.closest(CARD) && !lockup.parentElement?.closest(LOOSE)) found.push(lockup)
    }
    return found
  }

  // The desktop app takes at most this many videos in one batch.
  const MAX_BATCH = 200
  const selected = new Map() // video id -> { url, title }
  let active = false
  let bar = null
  let busy = false

  /** The video address and title on a card, or null when the card has no video link. */
  function videoOf(card) {
    if (TIKTOK) {
      const link = card.matches(TIKTOK_LINK) ? card : card.querySelector(TIKTOK_LINK)
      const video = link && tiktokVideo(link.getAttribute('href') || '')
      if (!video) return null
      const title = (
        card.querySelector('[data-e2e$="-desc"]')?.textContent ||
        // The picture's text reads "<caption> created by <name> with <sound>": the caption is the title.
        card
          .querySelector('img[alt]')
          ?.getAttribute('alt')
          ?.replace(/\s+created by [\s\S]*$/, '') ||
        link.getAttribute('aria-label') ||
        ''
      ).trim()
      return { ...video, title }
    }
    const link = [...card.querySelectorAll(LINK)].find((entry) =>
      /\/watch\?|\/shorts\//.test(entry.getAttribute('href') || '')
    )
    if (!link) return null
    let url
    try {
      url = new URL(link.getAttribute('href'), location.href)
    } catch {
      return null
    }
    const id = url.searchParams.get('v') || (url.pathname.match(/^\/shorts\/([\w-]+)/) || [])[1]
    if (!id) return null
    const title = (
      card.querySelector(
        '#video-title, h3, [class*="metadata-view-model__title"], [class*="TitleLink"]'
      )?.textContent ||
      link.getAttribute('title') ||
      link.getAttribute('aria-label') ||
      ''
    ).trim()
    return {
      id,
      url: url.pathname.startsWith('/shorts/')
        ? `https://www.youtube.com/shorts/${id}`
        : `https://www.youtube.com/watch?v=${id}`,
      title
    }
  }

  function setCheck(box, on) {
    box.setAttribute('aria-checked', String(on))
    box.closest('[data-lightning-card]')?.classList.toggle('lightning-picked', on)
  }

  function toggle(video, card) {
    if (selected.has(video.id)) selected.delete(video.id)
    else if (selected.size < MAX_BATCH)
      selected.set(video.id, { url: video.url, title: video.title })
    const box = card.querySelector('[data-lightning-box]')
    if (box) setCheck(box, selected.has(video.id))
    changed()
  }

  /** The video the watch page (or a Shorts page) is playing, or null on a list page. */
  function currentVideo() {
    if (TIKTOK) {
      const video = tiktokVideo(location.href)
      if (!video) return null
      const title = (
        document.querySelector('[data-e2e="browse-video-desc"], [data-e2e="video-desc"]')
          ?.textContent || document.title.replace(/ \| TikTok$/, '')
      ).trim()
      return { ...video, title }
    }
    const url = new URL(location.href)
    const id = url.pathname.startsWith('/shorts/')
      ? (url.pathname.match(/^\/shorts\/([\w-]+)/) || [])[1]
      : url.pathname === '/watch'
        ? url.searchParams.get('v')
        : null
    if (!id) return null
    const heading = document.querySelector('h1.ytd-watch-metadata, ytd-watch-metadata h1, h1')
    const title = (heading?.textContent || document.title.replace(/ - YouTube$/, '')).trim()
    return {
      id,
      url: url.pathname.startsWith('/shorts/')
        ? `https://www.youtube.com/shorts/${id}`
        : `https://www.youtube.com/watch?v=${id}`,
      title
    }
  }

  function toggleCurrent() {
    const video = currentVideo()
    if (!video) return
    if (selected.has(video.id)) selected.delete(video.id)
    else if (selected.size < MAX_BATCH)
      selected.set(video.id, { url: video.url, title: video.title })
    changed()
  }

  /** A pick changed: any "Sent" message gives way to the live count. */
  function changed() {
    flashUntil = 0
    updateBar()
  }

  /** Adds a checkbox to every video card on the page, and fixes the ones YouTube reused for another video. */
  function decorate() {
    if (!active) return
    for (const card of cardsOnPage()) {
      const video = videoOf(card)
      if (!video) continue
      const have = card.querySelector('[data-lightning-box]')
      if (have && card.dataset.lightningCard === video.id) continue
      // Either new, or YouTube put another video in this card (or dropped our checkbox): start over.
      card.querySelectorAll('[data-lightning-box]').forEach((old) => old.remove())
      card.dataset.lightningCard = video.id
      card.setAttribute('data-lightning-card', video.id)
      const thumb = (!TIKTOK && card.querySelector(THUMB)) || card
      if (getComputedStyle(thumb).position === 'static') thumb.style.position = 'relative'

      // The ui-kit checkbox is its own Shadow-DOM host: role, tabindex and aria-checked sit on the host,
      // so the presses below (which swallow the page's) and the keyboard code read it like a plain element.
      const box = kit.checkbox({
        label: t('yt_aria', { t: video.title || t('yt_video') }),
        site: SITE,
        dir: I18N.dir(lang)
      }).host
      box.setAttribute('data-lightning-box', video.id)
      box.classList.add('lightning-box')
      thumb.appendChild(box)
      setCheck(box, selected.has(video.id))
    }
    updateBar()
  }

  /** The card under a press. What is on top there may lie outside the card (a preview, a badge, an
   * overlay), so everything under the pointer is looked at, not only the event's target. */
  function cardFrom(event) {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('#lightning-select-bar, #lightning-select-toggle')) return null
    const own = target?.closest('[data-lightning-card]')
    if (own) return own
    // YouTube's header, menus, dialogs and the side guide stay usable over the cards.
    if (
      target?.closest(
        '#masthead-container, ytd-masthead, tp-yt-app-drawer, ytd-popup-container, ' +
          'tp-yt-iron-dropdown, ytd-mini-guide-renderer, #movie_player, ytd-feed-filter-chip-bar-renderer'
      )
    )
      return null
    if (event.type.startsWith('key')) return null
    for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
      const card = element.closest('[data-lightning-card]')
      if (card) return card
    }
    return null
  }

  function swallow(event) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  // In select mode a press anywhere on a card ticks its video and nothing else: YouTube acts on the
  // press as well as the click, so all of them are kept from it. First on the window, before its own.
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'click']) {
    window.addEventListener(
      type,
      (event) => {
        // A copy left behind by a reloaded extension stays out of the way of the live one.
        if (!active || event.button !== 0 || !api.runtime?.id) return
        const card = cardFrom(event)
        const video = card && videoOf(card)
        if (!video) return
        swallow(event)
        // Only the person's own click: a click another script fires again would undo the tick.
        if (type === 'click' && event.isTrusted) toggle(video, card)
      },
      true
    )
  }
  // Space or Enter ticks: on the box, and on a card's own link, which Enter would open.
  window.addEventListener(
    'keydown',
    (event) => {
      if (!active || (event.key !== 'Enter' && event.key !== ' ')) return
      if (!(event.target instanceof Element)) return
      const onBox = event.target.closest('[data-lightning-box]')
      if (!onBox && !(event.key === 'Enter' && event.target.closest('a[href]'))) return
      const card = cardFrom(event)
      const video = card && videoOf(card)
      if (!video) return
      swallow(event)
      toggle(video, card)
    },
    true
  )

  // A status message stays up for a moment; the counts do not overwrite it.
  let flashUntil = 0

  /** Sets a label only when its text changed (the page observer watches this bar too). */
  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text
  }

  function updateBar() {
    if (!bar) return
    const count = selected.size
    const loaded = document.querySelectorAll('[data-lightning-card]').length
    // Buttons always follow the picks; only the count text gives way to a status message.
    if (Date.now() >= flashUntil) {
      setText(
        bar.count,
        count === 0
          ? t('yt_none')
          : `${t('yt_n', { n: count })}${count >= MAX_BATCH ? ' ' + t('yt_max') : ''}`
      )
    }
    bar.send.setLabel(count > 0 ? t('yt_dl_n', { n: count }) : t('yt_dl'))
    bar.send.disabled = count === 0 || busy
    bar.clear.disabled = count === 0 || busy
    bar.invert.disabled = loaded === 0 || busy
    bar.selectAll.disabled = loaded === 0 || busy || count >= MAX_BATCH
    const current = currentVideo()
    bar.this.hidden = !current
    if (current) bar.this.setAttribute('aria-pressed', String(selected.has(current.id)))
  }

  function relabelBar() {
    if (!bar) return
    bar.selectAll.setLabel(t('yt_all'))
    bar.invert.setLabel(t('yt_invert'))
    bar.clear.setLabel(t('yt_clear'))
    bar.done.setLabel(t('yt_done'))
    bar.this.setLabel(t('yt_this'))
    bar.root.dir = I18N.dir(lang)
    updateBar()
  }

  let setActive = function setActiveState(on) {
    if (on === active) return
    if (!on && selected.size > 0 && !confirm(t('yt_discard', { n: selected.size }))) return
    active = on
    document.documentElement.classList.toggle('lightning-select-on', on)
    if (on) {
      mountBar()
      decorate()
    } else {
      document.querySelectorAll('[data-lightning-card]').forEach((card) => {
        card.classList.remove('lightning-picked')
        card.querySelector('[data-lightning-box]')?.remove()
        delete card.dataset.lightningCard
        card.removeAttribute('data-lightning-card')
      })
      selected.clear()
      unmountBar()
    }
    updateBar()
  }

  /** A kit button; `variant` is 'primary' or 'ghost'. */
  function button(variant, onClick) {
    return kit.button({ variant, onClick })
  }

  /** Every decorated card on the page, with its video. */
  function loadedVideos() {
    const out = []
    for (const card of document.querySelectorAll('[data-lightning-card]')) {
      const video = videoOf(card)
      if (video) out.push({ card, video })
    }
    return out
  }

  function selectAllLoaded() {
    for (const { card, video } of loadedVideos()) {
      if (selected.size >= MAX_BATCH) break
      if (!selected.has(video.id)) selected.set(video.id, { url: video.url, title: video.title })
      const box = card.querySelector('[data-lightning-box]')
      if (box) setCheck(box, true)
    }
    changed()
  }

  function invertSelection() {
    for (const { card, video } of loadedVideos()) {
      if (selected.has(video.id)) selected.delete(video.id)
      else if (selected.size < MAX_BATCH)
        selected.set(video.id, { url: video.url, title: video.title })
      const box = card.querySelector('[data-lightning-box]')
      if (box) setCheck(box, selected.has(video.id))
    }
    changed()
  }

  function clearSelection() {
    selected.clear()
    document.querySelectorAll('[data-lightning-box]').forEach((box) => setCheck(box, false))
    changed()
  }

  function mountBar() {
    if (bar) return
    const surface = kit.bar({ id: 'lightning-select-bar', site: SITE, dir: I18N.dir(lang), theme })
    const thisOne = button('ghost', toggleCurrent)
    thisOne.setAttribute('aria-pressed', 'false')
    const selectAll = button('ghost', selectAllLoaded)
    const invert = button('ghost', invertSelection)
    const clear = button('ghost', clearSelection)
    const send = button('primary', sendSelected)
    const done = button('ghost', () => setActive(false))
    surface.actions.append(thisOne, selectAll, invert, clear, send, done)
    document.documentElement.appendChild(surface.host)
    bar = {
      root: surface.host,
      count: surface.count,
      selectAll,
      invert,
      clear,
      send,
      done,
      this: thisOne
    }
    relabelBar()
  }

  function unmountBar() {
    bar?.root.remove()
    bar = null
  }

  function flash(text) {
    if (!bar) return
    flashUntil = Date.now() + 2500
    bar.count.textContent = text
    setTimeout(updateBar, 2500)
  }

  async function sendSelected() {
    if (selected.size === 0 || busy) return
    if (selected.size > MAX_BATCH) {
      flash(t('yt_limit', { n: MAX_BATCH }))
      return
    }
    busy = true
    updateBar()
    const videos = [...selected.values()]
    try {
      const response = await api.runtime.sendMessage({ type: 'youtube-batch', videos })
      if (response?.result === 'ok') {
        selected.clear()
        document.querySelectorAll('[data-lightning-box]').forEach((box) => setCheck(box, false))
        flash(t('yt_sent', { n: response.started ?? videos.length }))
      } else {
        flash(response?.message || t('yt_fail'))
      }
    } catch {
      flash(t('yt_fail'))
    } finally {
      busy = false
      updateBar()
    }
  }

  // The small button that turns select mode on or off, always visible on YouTube pages.
  const toggleControl = button('primary', () => setActive(!active))
  const toggleButton = kit.floating({
    id: 'lightning-select-toggle',
    site: SITE,
    dir: I18N.dir(lang),
    theme,
    button: toggleControl
  }).host
  toggleControl.setAttribute('aria-pressed', 'false')
  toggleControl.setLabel(t('yt_toggle'))
  const syncToggle = () => {
    toggleControl.setAttribute('aria-pressed', String(active))
    toggleControl.setLabel(active ? t('yt_stop') : t('yt_toggle'))
    // While the bar is up, "Done" is the way out, so the toggle steps aside.
    toggleButton.hidden = active
  }

  // Keyboard: Ctrl/Cmd+A selects all loaded videos; Esc clears, then leaves select mode.
  // Ignored while typing in a text field, so search boxes and comments still work.
  document.addEventListener('keydown', (event) => {
    if (!active) return
    const typing =
      event.target instanceof Element &&
      event.target.closest('input, textarea, [contenteditable="true"]')
    if (typing && !event.target.matches('[data-lightning-box]')) return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      selectAllLoaded()
    } else if (event.key === 'Escape') {
      if (selected.size > 0) clearSelection()
      else setActive(false)
    }
  })
  // Loaded at document_start (so its presses come before the page's and other extensions'), the
  // button waits for the page.
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () =>
      document.documentElement.appendChild(toggleButton)
    )
  else document.documentElement.appendChild(toggleButton)
  const baseSetActive = setActive
  setActive = (on) => {
    baseSetActive(on)
    syncToggle()
  }

  // Lists load as the person scrolls, and YouTube changes pages without reloading: keep up.
  // The bar's own changes (its labels) are not page changes: they are ignored.
  const inOwnBar = (node) => {
    const element = node instanceof Element ? node : node.parentElement
    return !!element?.closest('#lightning-select-bar, #lightning-select-toggle')
  }
  let frame = 0
  const observer = new MutationObserver((records) => {
    if (!active || frame) return
    if (records.every((record) => inOwnBar(record.target))) return
    frame = requestAnimationFrame(() => {
      frame = 0
      decorate()
    })
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })

  // The popup and the background can turn select mode on and off.
  api.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type === 'youtube-select') {
      setActive(message.on === undefined ? !active : message.on)
      respond({ active })
      return false
    }
    if (message?.type === 'youtube-select-state') {
      respond({ active, count: selected.size })
      return false
    }
    return false
  })
})()
