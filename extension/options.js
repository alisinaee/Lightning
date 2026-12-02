// The options page: what the old popup kept under "Options", saving as you change it (no Save button).
// A switch or a list saves at once; a typed field saves a moment after you stop (and when you leave it).
const api = typeof browser !== 'undefined' ? browser : chrome
const $ = (id) => document.getElementById(id)
const I18N = window.LightningI18n
const DEFAULTS = {
  enabled: true,
  key: '',
  minSizeMB: 0,
  excluded: '',
  videoCookies: 'save',
  spotifyStart: false,
  lang: '',
  theme: ''
}
const SAVE_DELAY_MS = 400

let lang = I18N.pick('', api.i18n?.getUILanguage?.() || navigator.language)
const t = (key, vars) => I18N.t(lang, key, vars)

function applyLang() {
  document.documentElement.lang = lang
  document.documentElement.dir = I18N.dir(lang)
  document.title = `Lightning · ${t('opt_title')}`
  for (const node of document.querySelectorAll('[data-i18n]'))
    node.textContent = t(node.dataset.i18n)
  for (const node of document.querySelectorAll('[data-i18n-ph]'))
    node.placeholder = t(node.dataset.i18nPh)
}

let hideTimer = 0
/** Says what happened in the live region; "Saved" fades after a moment. */
function say(text, keep = false) {
  const node = $('state')
  node.textContent = text
  clearTimeout(hideTimer)
  if (!keep) hideTimer = setTimeout(() => (node.textContent = ''), 2000)
}

async function save(fields) {
  say(t('opt_saving'), true)
  await api.storage.local.set(fields)
  say(t('saved'))
}

/** Saves a typed field after a pause, and right away when it loses focus. */
function live(id, read, extra) {
  const node = $(id)
  let timer = 0
  const commit = async () => {
    clearTimeout(timer)
    await save({ [id]: read(node) })
    extra?.()
  }
  node.addEventListener('input', () => {
    clearTimeout(timer)
    say(t('opt_saving'), true)
    timer = setTimeout(commit, SAVE_DELAY_MS)
  })
  node.addEventListener('change', commit)
  node.addEventListener('blur', () => timer && commit())
}

async function load() {
  const saved = { ...DEFAULTS, ...(await api.storage.local.get(DEFAULTS)) }
  lang = I18N.pick(saved.lang, api.i18n?.getUILanguage?.() || navigator.language)
  if (saved.theme === 'light' || saved.theme === 'dark')
    document.documentElement.dataset.theme = saved.theme
  applyLang()
  $('enabled').checked = saved.enabled
  $('key').value = saved.key
  $('minSizeMB').value = saved.minSizeMB
  $('excluded').value = saved.excluded
  $('spotifyStart').checked = saved.spotifyStart
  // Downloads always save the sign-in in Lightning now; an older 'send' setting shows as 'save'.
  $('videoCookies').value = saved.videoCookies === 'send' ? 'save' : saved.videoCookies
}

live('enabled', (n) => n.checked)
live('spotifyStart', (n) => n.checked)
live('videoCookies', (n) => n.value)
live('minSizeMB', (n) => Math.max(0, Number(n.value) || 0))
live('excluded', (n) => n.value)
live(
  'key',
  (n) => n.value.trim(),
  async () => {
    // Say at once whether the key fits.
    const { result } = (await api.runtime.sendMessage({ type: 'test' })) || {}
    say(result === 'ok' ? t('key_saved') : t(result === 'key' ? 'badkey_t' : 'down_t'))
  }
)

$('repair').addEventListener('click', async (event) => {
  const button = event.currentTarget
  button.setAttribute('aria-busy', 'true')
  const { changed } = (await api.runtime.sendMessage({ type: 'repair' })) || {}
  button.removeAttribute('aria-busy')
  if (changed) await load()
  say(changed ? t('key_saved') : t('repair_none'))
})

load()
