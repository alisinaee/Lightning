#!/usr/bin/env node
// Builds the browser extension's design tokens from the app's own stylesheet, so the popup and the
// on-page UI use the same colours, radius and font stack as Lightning (read-only on src/).
//
//   node scripts/extension-tokens.mjs            writes extension/tokens.css and extension/tokens.js
//   node scripts/extension-tokens.mjs --check    exits 1 when those files are out of date
//
// tokens.css is linked by the extension's own pages (popup.html, options.html). A content script
// cannot link a file without web_accessible_resources (which would also expose it to every page), so
// the same text is also written as tokens.js: `self.LightningTokens.css` is put in the Shadow DOM of
// the injected UI by ui-kit.js. One source, two outputs.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format, resolveConfig } from 'prettier'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(root, 'src/renderer/src/assets/main.css')
const OUT_CSS = join(root, 'extension/tokens.css')
const OUT_JS = join(root, 'extension/tokens.js')

// What the extension takes from the app (names are the app's own).
const TAKE = [
  'bg',
  'bg-secondary',
  'bg-tertiary',
  'input-bg',
  'track-bg',
  'text',
  'text-secondary',
  'text-tertiary',
  'border',
  'border-subtle',
  'border-strong',
  'color-accent',
  'color-accent-onsolid',
  'color-success',
  'color-danger',
  'color-danger-bg',
  'color-danger-border',
  'status-downloading',
  'status-paused',
  'status-done',
  'status-failed'
]

// The accent follows the site, like the app's sections. The default is the app's own accent.
const SITES = { youtube: '#e53935', tiktok: '#fe2c55', spotify: '#1db954' }

/** The text of the block that starts at `open` (the index of its `{`). */
function block(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}' && (depth -= 1) === 0) return text.slice(open + 1, i)
  }
  throw new Error('unbalanced braces in main.css')
}

/** `--name: value;` pairs of a block (comments dropped). */
function declarations(body) {
  const out = {}
  for (const match of body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/--([\w-]+)\s*:\s*([^;]+);/g))
    out[match[1]] = match[2].trim().replace(/\s+/g, ' ')
  return out
}

function readApp() {
  const css = readFileSync(SOURCE, 'utf8')
  const light = css.indexOf(':root {')
  const darkMedia = css.indexOf('@media (prefers-color-scheme: dark)')
  const darkRoot = css.indexOf(':root {', darkMedia)
  if (light < 0 || darkMedia < 0 || darkRoot < 0) throw new Error('main.css has no :root tokens')
  const theme = css.indexOf('@theme inline')
  const font = (name) =>
    declarations(block(css, css.indexOf('{', theme)))[name]?.replace(/\s+/g, ' ') ?? ''
  return {
    light: declarations(block(css, css.indexOf('{', light))),
    dark: declarations(block(css, css.indexOf('{', darkRoot))),
    sans: font('font-sans'),
    mono: font('font-mono')
  }
}

const channel = (value) => {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const luminance = (hex) => {
  const [r, g, b] = rgb(hex).map(channel)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const toHex = (parts) =>
  `#${parts.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`

/** The accent darkened (towards black) until white text on it reads at 4.5:1. Buttons use this; the
 * raw brand colour stays for rings, bars and dots. */
function solidFor(hex) {
  let out = hex
  for (let step = 0; step < 40 && contrast(out, '#ffffff') < 4.5; step += 1)
    out = toHex(rgb(hex).map((v) => v * (1 - 0.02 * (step + 1))))
  return out
}

function declare(map, indent = '  ') {
  return Object.entries(map)
    .map(([name, value]) => `${indent}--${name}: ${value};`)
    .join('\n')
}

async function build() {
  const app = readApp()
  const pick = (source) =>
    Object.fromEntries(TAKE.filter((n) => source[n]).map((n) => [n, source[n]]))
  for (const name of TAKE)
    if (!app.light[name]) throw new Error(`main.css lost the token --${name}`)

  const shared = {
    radius: app.light.radius || '10px',
    'radius-sm': 'calc(var(--radius) * 0.6)',
    'radius-md': 'calc(var(--radius) * 0.8)',
    'radius-lg': 'var(--radius)',
    'radius-pill': '999px',
    'space-1': '4px',
    'space-2': '8px',
    'space-3': '12px',
    'space-4': '16px',
    'space-5': '20px',
    'space-6': '24px',
    'font-sans': app.sans,
    'font-mono': app.mono,
    // Feedback inside 150 ms (the extension's UX rule): every transition uses this.
    dur: '120ms',
    ease: 'cubic-bezier(0.2, 0, 0, 1)',
    'ring-width': '2px',
    'ring-offset': '2px',
    'focus-ring': '2px solid var(--site-accent, var(--color-accent))',
    // The accent of the current site; the default is the app's. A host or page sets data-site.
    'site-accent': 'var(--color-accent)',
    'site-solid': 'var(--color-accent)',
    'site-onsolid': 'var(--color-accent-onsolid)'
  }
  const lightExtra = {
    'shadow-pop': '0 8px 24px rgba(0, 0, 0, 0.18)',
    scrim: 'rgba(0, 0, 0, 0.45)'
  }
  const darkExtra = { 'shadow-pop': '0 8px 24px rgba(0, 0, 0, 0.5)', scrim: 'rgba(0, 0, 0, 0.6)' }

  const sites = Object.entries(SITES)
    .map(([name, accent]) => {
      const solid = solidFor(accent)
      return (
        `:root[data-site='${name}'], body[data-site='${name}'], :host([data-site='${name}']) {\n` +
        `  --site-accent: ${accent};\n  --site-solid: ${solid};\n  --site-onsolid: #ffffff;\n}`
      )
    })
    .join('\n')

  const css = `/* Generated by scripts/extension-tokens.mjs from src/renderer/src/assets/main.css. Do not edit.
   Light and dark follow the browser (or data-theme="light|dark" on the root, when Lightning says). */
:root,
:host {
  color-scheme: light dark;
${declare({ ...pick(app.light), ...lightExtra, ...shared })}
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']),
  :host(:not([data-theme='light'])) {
${declare({ ...pick(app.dark), ...darkExtra }, '    ')}
  }
}
:root[data-theme='dark'],
:host([data-theme='dark']) {
${declare({ ...pick(app.dark), ...darkExtra })}
}
/* Per-site accent, like the app's sections. */
${sites}
`
  const accents = {
    default: { light: app.light['color-accent'], dark: app.dark['color-accent'] },
    ...Object.fromEntries(Object.entries(SITES).map(([n, c]) => [n, { light: c, dark: c }]))
  }
  const js = `// Generated by scripts/extension-tokens.mjs. Do not edit.
// The tokens as text, for the Shadow DOM of the injected UI (see ui-kit.js).
self.LightningTokens = ${JSON.stringify({ css, accents }, null, 2)}
`
  // Written the way the repo's Prettier formats it, so `npm run format` leaves the files alone.
  const options = { ...(await resolveConfig(OUT_CSS)), filepath: undefined }
  return {
    css: await format(css, { ...options, parser: 'css' }),
    js: await format(js, { ...options, parser: 'babel' })
  }
}

const { css, js } = await build()
if (process.argv.includes('--check')) {
  const same = (path, text) => {
    try {
      return readFileSync(path, 'utf8') === text
    } catch {
      return false
    }
  }
  if (!same(OUT_CSS, css) || !same(OUT_JS, js)) {
    console.error(
      'extension/tokens.css or tokens.js is out of date: run node scripts/extension-tokens.mjs'
    )
    process.exit(1)
  }
  console.log('extension tokens are up to date')
} else {
  writeFileSync(OUT_CSS, css)
  writeFileSync(OUT_JS, js)
  console.log('wrote extension/tokens.css and extension/tokens.js')
}
