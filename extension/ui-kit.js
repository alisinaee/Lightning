// A tiny, dependency-free UI kit for what the extension puts on web pages: button, chip, spinner,
// checkbox, toast, floating pill and a sticky action bar. Everything lives in a Shadow DOM, so the
// page cannot restyle it, and it looks like Lightning because it is built from the app's tokens.
//
// How the tokens get in: a content script cannot link tokens.css without exposing it to every page
// (web_accessible_resources), so scripts/extension-tokens.mjs also writes tokens.js, which holds the
// same CSS as text (`self.LightningTokens.css`). Load tokens.js before this file; each shadow root
// gets that text plus the kit's own rules (adopted as a constructed stylesheet, which a page's
// Content-Security-Policy does not block; a <style> element is the fallback).
//
// Elements are built with the DOM API only (no innerHTML): YouTube enforces Trusted Types.
;(function (root) {
  if (root.LightningKit) return

  const TOKENS = root.LightningTokens || { css: '', accents: {} }
  const SVG = 'http://www.w3.org/2000/svg'

  const KIT_CSS = `
    :host { all: initial; display: inline-block; font: 500 13px/1.4 var(--font-sans); color: var(--text); }
    :host([hidden]) { display: none !important; }
    *, *::before, *::after { box-sizing: border-box; }
    .lx-btn {
      all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
      gap: var(--space-2); min-height: 32px; padding: 0 var(--space-4); border: 1px solid transparent;
      border-radius: var(--radius-pill); font: 600 13px/1 var(--font-sans); cursor: pointer; white-space: nowrap;
      transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease), transform var(--dur) var(--ease), opacity var(--dur) var(--ease);
    }
    .lx-btn:focus-visible, :host(.lx-check-host:focus-visible) { outline: var(--focus-ring); outline-offset: var(--ring-offset); }
    .lx-btn:active:not([disabled]) { transform: scale(0.97); }
    .lx-btn[hidden] { display: none; }
    .lx-btn[disabled] { opacity: 0.5; cursor: default; }
    .lx-btn[aria-busy="true"] { cursor: progress; }
    .lx-primary { background: var(--site-solid); color: var(--site-onsolid); }
    .lx-primary:hover:not([disabled]) { filter: brightness(1.08); }
    .lx-secondary { background: var(--bg-tertiary); color: var(--text); border-color: var(--border-strong); }
    .lx-secondary:hover:not([disabled]) { background: var(--track-bg); }
    .lx-ghost { background: transparent; color: var(--text); }
    .lx-ghost:hover:not([disabled]) { background: var(--bg-tertiary); }
    .lx-ghost[aria-pressed="true"] { background: var(--bg-tertiary); border-color: var(--site-accent); }
    .lx-icon-btn { padding: 0; width: 32px; }
    .lx-icon { width: 16px; height: 16px; flex: none; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .lx-state { display: none; }
    .lx-btn[aria-busy="true"] .lx-state-busy, .lx-btn[data-state="ok"] .lx-state-ok, .lx-btn[data-state="error"] .lx-state-error { display: inline-block; }
    .lx-btn[aria-busy="true"] .lx-lead, .lx-btn[data-state] .lx-lead { display: none; }
    .lx-spinner { width: 14px; height: 14px; border: 2px solid currentColor; border-inline-end-color: transparent; border-radius: 50%; animation: lx-spin 0.7s linear infinite; }
    @keyframes lx-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .lx-spinner { animation: lx-pulse 1.4s ease-in-out infinite; } @keyframes lx-pulse { 50% { opacity: 0.35; } } .lx-btn { transition: none; } }
    .lx-chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: var(--radius-pill); border: 1px solid var(--border-strong); background: var(--bg-tertiary); color: var(--text-secondary); font: 600 12px/1.3 var(--font-sans); }
    .lx-chip::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .lx-chip-ok { color: var(--status-done); } .lx-chip-warn { color: var(--status-paused); } .lx-chip-bad { color: var(--status-failed); }
    .lx-chip > span { color: var(--text); }
    /* The checkbox is the host itself: role, tabindex and aria-checked sit on it, the box is drawn inside. */
    :host(.lx-check-host) { display: inline-block; width: 24px; height: 24px; cursor: pointer; border-radius: 7px; }
    .lx-box { display: flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 7px; border: 2px solid var(--border-strong); background: var(--bg); color: var(--site-onsolid); box-shadow: 0 1px 4px rgba(0,0,0,.35); transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease); }
    .lx-box .lx-icon { opacity: 0; width: 14px; height: 14px; stroke-width: 3; }
    :host(:hover) .lx-box { border-color: var(--site-accent); }
    :host([aria-checked="true"]) .lx-box { background: var(--site-solid); border-color: var(--site-solid); }
    :host([aria-checked="true"]) .lx-box .lx-icon { opacity: 1; }
    .lx-bar { position: fixed; inset-inline: 0; bottom: var(--space-5); margin-inline: auto; width: max-content; max-width: calc(100vw - 24px); z-index: 2147483646;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--space-2); padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
      background: var(--bg-secondary); color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-pill); box-shadow: var(--shadow-pop); }
    .lx-bar .lx-count { min-width: 120px; font-weight: 600; }
    .lx-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
    .lx-float { position: fixed; inset-inline-end: var(--space-5); bottom: var(--space-5); z-index: 2147483645; box-shadow: var(--shadow-pop); border-radius: var(--radius-pill); }
    .lx-inline { display: inline-flex; vertical-align: middle; }
    .lx-toast { position: fixed; inset-block-start: var(--space-4); inset-inline-end: var(--space-4); z-index: 2147483647; max-width: 340px; display: flex; gap: var(--space-3); align-items: flex-start;
      padding: var(--space-3) var(--space-4); border-radius: var(--radius-lg); background: var(--bg-secondary); color: var(--text); border: 1px solid var(--border-strong);
      border-inline-start: 4px solid var(--site-accent); box-shadow: var(--shadow-pop); font: 600 13px/1.45 var(--font-sans); animation: lx-in var(--dur) var(--ease); }
    .lx-toast-ok { border-inline-start-color: var(--status-done); } .lx-toast-error { border-inline-start-color: var(--status-failed); }
    @keyframes lx-in { from { opacity: 0; transform: translateY(-6px); } }
    @media (prefers-reduced-motion: reduce) { .lx-toast { animation: none; } }
  `

  let sheet
  /** The shared constructed stylesheet (null where the browser has none). */
  function sharedSheet() {
    if (sheet !== undefined) return sheet
    try {
      sheet = new CSSStyleSheet()
      sheet.replaceSync(TOKENS.css + KIT_CSS)
    } catch {
      sheet = null
    }
    return sheet
  }

  /** A host element with a shadow root that carries the tokens and the kit's rules. `site` picks the
   * accent ('youtube', 'tiktok', 'spotify'; none = Lightning's own), `dir` is 'ltr' or 'rtl'. */
  function surface({ id, site, dir, theme } = {}) {
    const host = document.createElement('lightning-ui')
    if (id) host.id = id
    const shadow = host.attachShadow({ mode: 'open' })
    const shared = sharedSheet()
    if (shared && 'adoptedStyleSheets' in shadow) shadow.adoptedStyleSheets = [shared]
    else {
      const style = document.createElement('style')
      style.textContent = TOKENS.css + KIT_CSS
      shadow.append(style)
    }
    const api = {
      host,
      root: shadow,
      add: (...nodes) => shadow.append(...nodes),
      setSite(value) {
        if (value) host.setAttribute('data-site', value)
        else host.removeAttribute('data-site')
      },
      setDir(value) {
        if (value) host.dir = value
      },
      setTheme(value) {
        if (value === 'light' || value === 'dark') host.setAttribute('data-theme', value)
        else host.removeAttribute('data-theme')
      },
      remove: () => host.remove()
    }
    api.setSite(site)
    api.setDir(dir)
    api.setTheme(theme)
    return api
  }

  const ICONS = {
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    x: ['M6 6l12 12', 'M18 6L6 18'],
    // Lightning's bolt.
    bolt: ['M13 2L4 14h6l-1 8 9-12h-6z'],
    download: ['M12 4v10', 'M7.5 10.5L12 15l4.5-4.5', 'M5 19h14']
  }

  /** A small stroke icon as an SVG element ('check', 'x', 'bolt', 'download'). */
  function icon(name, className = '') {
    const svg = document.createElementNS(SVG, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('class', `lx-icon ${className}`.trim())
    for (const d of ICONS[name] || []) {
      const path = document.createElementNS(SVG, 'path')
      path.setAttribute('d', d)
      svg.append(path)
    }
    return svg
  }

  function spinner() {
    const node = document.createElement('span')
    node.className = 'lx-spinner'
    node.setAttribute('aria-hidden', 'true')
    return node
  }

  /** A button. `variant`: 'primary' | 'secondary' | 'ghost'. `icon`: a name from icon(). Gets
   * setLabel(text), setBusy(on) (spinner at once, clicks ignored) and flash('ok' | 'error'). */
  function button({
    label = '',
    variant = 'secondary',
    icon: lead,
    title,
    onClick,
    className = ''
  } = {}) {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = `lx-btn lx-${variant} ${className}`.trim()
    if (title) el.title = title
    const text = document.createElement('span')
    text.className = 'lx-label'
    const busy = spinner()
    busy.classList.add('lx-state', 'lx-state-busy')
    const ok = icon('check', 'lx-state lx-state-ok')
    const bad = icon('x', 'lx-state lx-state-error')
    if (lead) el.append(icon(lead, 'lx-lead'))
    el.append(busy, ok, bad, text)
    let timer = 0
    el.setLabel = (value) => {
      if (text.textContent !== value) text.textContent = value
      text.hidden = !value
      if (!value) el.classList.add('lx-icon-btn')
      else el.classList.remove('lx-icon-btn')
    }
    el.setBusy = (on) => {
      clearTimeout(timer)
      el.removeAttribute('data-state')
      if (on) el.setAttribute('aria-busy', 'true')
      else el.removeAttribute('aria-busy')
    }
    el.flash = (state, ms = 1600) => {
      el.setBusy(false)
      el.setAttribute('data-state', state)
      timer = setTimeout(() => el.removeAttribute('data-state'), ms)
    }
    el.setLabel(label)
    if (onClick)
      el.addEventListener('click', (event) => {
        if (el.disabled || el.getAttribute('aria-busy') === 'true') return
        onClick(event, el)
      })
    return el
  }

  /** A status chip: tone 'ok' | 'warn' | 'bad' | 'neutral'. */
  function chip({ label = '', tone = 'neutral' } = {}) {
    const el = document.createElement('span')
    el.className = `lx-chip lx-chip-${tone}`
    const text = document.createElement('span')
    text.textContent = label
    el.append(text)
    return el
  }

  /** A checkbox that is its own Shadow-DOM host, to be placed in the page (a row, a card). The
   * host carries role, tabindex and aria-checked, so the page's own scripts and ours can read it.
   * With `onToggle`, a click or Space/Enter flips it; without, the caller handles presses. */
  function checkbox({ label = '', checked = false, site, dir, onToggle } = {}) {
    const s = surface({ site, dir })
    const host = s.host
    host.classList.add('lx-check-host')
    host.setAttribute('role', 'checkbox')
    host.tabIndex = 0
    host.setAttribute('aria-checked', String(checked))
    if (label) host.setAttribute('aria-label', label)
    const box = document.createElement('span')
    box.className = 'lx-box'
    box.append(icon('check'))
    s.add(box)
    const set = (on) => host.setAttribute('aria-checked', String(on))
    if (onToggle) {
      const flip = () => {
        const next = host.getAttribute('aria-checked') !== 'true'
        set(next)
        onToggle(next)
      }
      host.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        flip()
      })
      host.addEventListener('keydown', (event) => {
        if (event.key !== ' ' && event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        flip()
      })
    }
    return { ...s, set, isChecked: () => host.getAttribute('aria-checked') === 'true' }
  }

  let currentToast = null
  /** A message in the corner of the page, announced to screen readers; one at a time. `kind`:
   * 'info' | 'ok' | 'error'. Gone after `ms` (errors stay twice as long). */
  function toast({ text, kind = 'info', ms = 5000, site, dir, theme } = {}) {
    currentToast?.remove()
    const s = surface({ id: 'lightning-toast', site, dir, theme })
    const box = document.createElement('div')
    box.className = `lx-toast lx-toast-${kind}`
    box.setAttribute('role', kind === 'error' ? 'alert' : 'status')
    box.append(icon('bolt'))
    const message = document.createElement('span')
    message.textContent = text
    box.append(message)
    s.add(box)
    ;(document.body || document.documentElement).append(s.host)
    const timer = setTimeout(() => s.remove(), kind === 'error' ? ms * 2 : ms)
    const remove = s.remove
    s.remove = () => {
      clearTimeout(timer)
      remove()
      if (currentToast === s) currentToast = null
    }
    currentToast = s
    return s
  }

  /** The sticky action bar at the bottom of the page: `count` is a live status text, `actions` holds
   * the buttons. Not mounted until the caller appends `host` to the document. */
  function bar({ id, site, dir, theme } = {}) {
    const s = surface({ id, site, dir, theme })
    const box = document.createElement('div')
    box.className = 'lx-bar'
    box.setAttribute('role', 'region')
    const count = document.createElement('span')
    count.className = 'lx-count'
    count.setAttribute('role', 'status')
    count.setAttribute('aria-live', 'polite')
    const actions = document.createElement('div')
    actions.className = 'lx-actions'
    box.append(count, actions)
    s.add(box)
    return { ...s, box, count, actions }
  }

  /** A button floating in the corner of the page (the select-mode toggle, a fallback header button).
   * `inline: true` puts it in the flow instead (inside a page's action row). */
  function floating({ id, site, dir, theme, inline = false, button: node } = {}) {
    const s = surface({ id, site, dir, theme })
    const wrap = document.createElement('div')
    wrap.className = inline ? 'lx-inline' : 'lx-float'
    if (node) wrap.append(node)
    s.add(wrap)
    return { ...s, wrap }
  }

  /** CSS for the page's own elements (what the kit cannot reach from inside a shadow root). A constructed
   * stylesheet is used: a page's Content-Security-Policy can block an inline <style>. Returns a remover. */
  function pageStyle(css) {
    try {
      const page = new CSSStyleSheet()
      page.replaceSync(css)
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, page]
      return () => {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((entry) => entry !== page)
      }
    } catch {
      const style = document.createElement('style')
      style.textContent = css
      ;(document.head || document.documentElement).append(style)
      return () => style.remove()
    }
  }

  /** The accent colour of a site for page-level CSS (outlines on the page's own elements). */
  function accent(site) {
    const entry = TOKENS.accents[site] ||
      TOKENS.accents.default || { light: '#c36b05', dark: '#d8a44c' }
    const dark = !!root.matchMedia?.('(prefers-color-scheme: dark)').matches
    return dark ? entry.dark : entry.light
  }

  root.LightningKit = {
    surface,
    button,
    chip,
    spinner,
    icon,
    checkbox,
    toast,
    bar,
    floating,
    pageStyle,
    accent
  }
})(typeof self !== 'undefined' ? self : globalThis)
