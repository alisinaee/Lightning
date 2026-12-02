// What a Spotify address or URI stands for. Shared by the background script (right-click menu), the
// popup and the Spotify page script, each of which loads this file first.
;(function (root) {
  const KINDS = ['track', 'album', 'playlist']
  const ID = /^[A-Za-z0-9]{10,32}$/

  /** { kind, id, url } for a track, album or playlist address, or a `spotify:` URI; null for
   * anything else (an artist page, search, a local file). `url` is the canonical web address. */
  function parse(value) {
    const text = String(value || '').trim()
    let kind
    let id
    const uri = text.match(/^spotify:(?:user:[^:]+:)?(track|album|playlist):([A-Za-z0-9]+)$/i)
    if (uri) {
      kind = uri[1].toLowerCase()
      id = uri[2]
    } else {
      let url
      try {
        url = new URL(text)
      } catch {
        return null
      }
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'open.spotify.com')
        return null
      // A locale prefix (/intl-de/) and a /user/<name>/ prefix may come first.
      const match = url.pathname.match(
        /^\/(?:intl-[a-z-]+\/)?(?:user\/[^/]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)\/?$/i
      )
      if (!match) return null
      kind = match[1].toLowerCase()
      id = match[2]
    }
    if (!KINDS.includes(kind) || !ID.test(id)) return null
    return { kind, id, url: `https://open.spotify.com/${kind}/${id}` }
  }

  root.LightningSpotify = {
    parse,
    /** The match patterns of the pages and links the right-click menu is offered on. */
    patterns: KINDS.flatMap((kind) => [
      `https://open.spotify.com/${kind}/*`,
      `https://open.spotify.com/intl-*/${kind}/*`
    ])
  }
})(typeof self !== 'undefined' ? self : globalThis)
