import type { FetchLike, FetchResponse } from '../src/main/spotify/fetchTypes'

// A fake FetchLike for the YouTube and YouTube Music InnerTube search, and builders for small
// responses in the same shape. Node only.

export interface VideoItem {
  id: string
  title: string
  channel: string
  length?: string
}

export interface SongItem {
  id: string
  title: string
  artist: string
  album?: string
  length?: string
}

export function ytVideos(items: VideoItem[]): string {
  return JSON.stringify({
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: items.map((v) => ({
                    videoRenderer: {
                      videoId: v.id,
                      title: { runs: [{ text: v.title }] },
                      ownerText: { runs: [{ text: v.channel }] },
                      ...(v.length ? { lengthText: { simpleText: v.length } } : {})
                    }
                  }))
                }
              }
            ]
          }
        }
      }
    }
  })
}

export function ytmSongs(items: SongItem[]): string {
  return JSON.stringify({
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: items.map((s) => ({
                          musicResponsiveListItemRenderer: {
                            playlistItemData: { videoId: s.id },
                            flexColumns: [
                              {
                                musicResponsiveListItemFlexColumnRenderer: {
                                  text: { runs: [{ text: s.title }] }
                                }
                              },
                              {
                                musicResponsiveListItemFlexColumnRenderer: {
                                  text: {
                                    runs: [
                                      { text: s.artist },
                                      { text: ' • ' },
                                      { text: s.album ?? 'Album' },
                                      { text: ' • ' },
                                      { text: s.length ?? '3:00' }
                                    ]
                                  }
                                }
                              }
                            ]
                          }
                        }))
                      }
                    }
                  ]
                }
              }
            }
          }
        ]
      }
    }
  })
}

export const YTM_NO_RESULTS = JSON.stringify({
  contents: {
    tabbedSearchResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            content: {
              sectionListRenderer: {
                contents: [{ itemSectionRenderer: { contents: [{ messageRenderer: {} }] } }]
              }
            }
          }
        }
      ]
    }
  }
})

/** What a route answers: a JSON body, an HTTP status, or an Error to throw. */
export type Answer = string | number | Error

export interface FakeInnertube {
  fetch: FetchLike
  /** One entry per request: which host, and the query it carried. */
  calls: Array<{ host: 'ytm' | 'yt'; query: string; url: string; params: string }>
}

export function fakeInnertube(
  routes: Partial<Record<'ytm' | 'yt', (query: string, nth: number) => Answer>>
): FakeInnertube {
  const calls: FakeInnertube['calls'] = []
  const counts = { ytm: 0, yt: 0 }
  const fetch: FetchLike = async (url, init) => {
    const host = new URL(url).hostname === 'music.youtube.com' ? 'ytm' : 'yt'
    const body = JSON.parse(init?.body ?? '{}') as { query?: string; params?: string }
    calls.push({ host, query: body.query ?? '', url, params: body.params ?? '' })
    const route = routes[host]
    const answer: Answer = route ? route(body.query ?? '', counts[host]++) : YTM_NO_RESULTS
    if (answer instanceof Error) throw answer
    const status = typeof answer === 'number' ? answer : 200
    const text = typeof answer === 'string' ? answer : ''
    const res: FetchResponse = {
      status,
      headers: { get: () => null },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0)
    }
    return res
  }
  return { fetch, calls }
}
