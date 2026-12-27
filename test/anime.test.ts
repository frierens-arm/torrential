import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo, IncomingMessage, ServerResponse } from 'node:http'
import { DEFAULT_CONFIG } from '../src/config.js'
import { PROVIDER_COLORS, PROVIDER_IDS, PROVIDER_SHORT } from '../src/constants.js'
import { EMPTY_STATE, lastWatchedFor, recordProgress, recordWatched } from '../src/utils/state.js'
import { resumeOffer } from '../src/utils/resume.js'
import {
  animeShowRow,
  buildAnimeEpisodeList,
  clearHiyoriCache,
  hiyoriStreamQuality,
  nextAnimeEpisodeNumber,
  parseAniSkip,
  pickDefaultSubtitle,
  pickHlsStreams,
  pickSubtitles,
  resolveAnimeStream,
  selectAnimeSource,
  toSkipRange,
  type HiyoriEpisodesResponse,
  type HiyoriStream,
  type HiyoriWatchResponse
} from '../src/utils/hiyori.js'
import {
  buildAniCliArgs,
  createAniCliSource,
  normalizeAniCliQuality,
  parseAniCliDebug,
  parseAniCliHelp,
  parseAniCliLinkLine,
  resetAniCliCache
} from '../src/streams/sources/anime-anicli.js'
import { createHiyoriSource } from '../src/streams/sources/anime-hiyori.js'
import {
  ANIME_STREAM_SOURCE_IDS,
  animeTitleId,
  registerAnimeStreamSources,
  registerEveryStreamSource,
  resolveAnimeCandidates
} from '../src/utils/anime-sources.js'
import { listStreamSources, registerStreamSource } from '../src/streams/registry.js'
import type { AudioTrack } from '../src/types.js'
import type { StreamCandidate, TitleId } from '../src/streams/types.js'

const streams: HiyoriStream[] = [
  { url: 'https://cdn.example/low.m3u8', type: 'hls', referer: 'https://megaplay.buzz/', priority: 9, isActive: true },
  { url: 'https://cdn.example/dead.m3u8', type: 'hls', referer: 'https://megaplay.buzz/', priority: 1, isActive: false },
  { url: 'https://embed.example/stream', type: 'embed', referer: 'https://megaplay.buzz/', priority: 0, isActive: true },
  { url: 'https://cdn.example/best.m3u8', type: 'hls', referer: 'https://megaplay.buzz/', priority: 2, isActive: true },
  { url: 'https://cdn.example/noflag.m3u8', type: 'hls', referer: 'https://megaplay.buzz/', priority: 3 }
]

describe('pickHlsStreams', () => {
  it('drops inactive streams and non-hls types, then sorts by priority', () => {
    const picked = pickHlsStreams(streams)
    assert.deepEqual(
      picked.map(s => s.url),
      ['https://cdn.example/best.m3u8', 'https://cdn.example/noflag.m3u8', 'https://cdn.example/low.m3u8']
    )
    assert.equal(picked[0]?.referer, 'https://megaplay.buzz/')
  })

  it('returns an empty list when nothing is playable', () => {
    assert.deepEqual(pickHlsStreams(undefined), [])
    assert.deepEqual(pickHlsStreams([{ url: 'https://x/embed', type: 'embed', isActive: true }]), [])
    assert.deepEqual(pickHlsStreams([{ url: 'https://x/a.m3u8', type: 'hls', isActive: false }]), [])
  })
})

describe('pickSubtitles / pickDefaultSubtitle', () => {
  it('maps vtt files to subtitles and keeps the default flag', () => {
    const subs = pickSubtitles([
      { file: 'https://subs.example/eng.vtt', label: 'English', default: true },
      { file: 'https://subs.example/fre.vtt', label: 'French', default: false },
      { file: 'not-a-url', label: 'Broken' }
    ])
    assert.equal(subs.length, 2)
    assert.equal(subs[0]?.url, 'https://subs.example/eng.vtt')
    assert.equal(subs[0]?.default, true)
    assert.equal(pickDefaultSubtitle(subs)?.label, 'English')
    assert.equal(pickDefaultSubtitle([]), null)
  })
})

describe('skip ranges', () => {
  it('accepts valid ranges and rejects broken ones', () => {
    assert.deepEqual(toSkipRange({ start: 0, end: 89 }), { start: 0, end: 89 })
    assert.equal(toSkipRange({ start: 10, end: 10 }), null)
    assert.equal(toSkipRange({ start: -1, end: 10 }), null)
    assert.equal(toSkipRange({ start: 'a', end: 3 } as unknown as { start: number; end: number }), null)
    assert.equal(toSkipRange(null), null)
  })

  it('parses AniSkip results into intro and outro', () => {
    const skip = parseAniSkip({
      found: true,
      results: [
        { interval: { startTime: 3.2, endTime: 93.2 }, skipType: 'op' },
        { interval: { startTime: 1378.6, endTime: 1470 }, skipType: 'ed' }
      ]
    })
    assert.deepEqual(skip.intro, { start: 3.2, end: 93.2 })
    assert.deepEqual(skip.outro, { start: 1378.6, end: 1470 })
    assert.deepEqual(parseAniSkip({ found: false }), { intro: null, outro: null })
  })
})

describe('animeShowRow', () => {
  it('builds a direct-stream show row with a type marker and AniList id', () => {
    const row = animeShowRow({
      id: 154587,
      title: { romaji: 'Sousou no Frieren', english: 'Frieren: Beyond Journey’s End' },
      format: 'TV',
      seasonYear: 2023,
      episodes: 28
    })
    assert.equal(row.id, 'anime:154587')
    assert.equal(row.provider, 'anime')
    assert.equal(row.title, 'Frieren: Beyond Journey’s End')
    assert.equal(row.anime, true)
    assert.equal(row.anilistId, 154587)
    assert.equal(row.animeFormat, 'TV')
    assert.equal(row.animeYear, 2023)
    assert.equal(row.episodeCount, 28)
    assert.equal(row.streamUrl, undefined)
  })

  it('falls back to romaji/native when English is missing', () => {
    assert.equal(animeShowRow({ id: 1, title: { romaji: 'Romaji', native: 'Native' } }).title, 'Romaji')
    assert.equal(animeShowRow({ id: 2, title: { native: 'Native' } }).title, 'Native')
  })
})

const episodeData: HiyoriEpisodesResponse = {
  mappings: { anilistId: 154587, malId: 52991 },
  providers: {
    bee: {
      episodes: {
        sub: [
          { id: 'watch/bee/154587/sub/anikoto-1', number: 1, title: 'The Journey’s End' },
          { id: 'watch/bee/154587/sub/anikoto-2', number: 2 }
        ],
        dub: [{ id: 'watch/bee/154587/dub/anikoto-1', number: 1 }]
      }
    },
    sun: {
      episodes: {
        sub: [
          { id: 'watch/sun/154587/sub/icarus-1', number: 1, title: 'Sun title' },
          { id: 'watch/sun/154587/sub/icarus-2', number: 2 },
          { id: 'watch/sun/154587/sub/icarus-3', number: 3 }
        ]
      }
    }
  }
}

describe('anime episode list', () => {
  it('merges providers by episode number and respects the audio track', () => {
    const sub = buildAnimeEpisodeList(episodeData, 'sub')
    assert.deepEqual(sub.map(e => e.number), [1, 2, 3])
    assert.deepEqual(sub[0]?.providers.map(p => p.provider), ['bee', 'sun'])
    assert.equal(sub[0]?.title, 'The Journey’s End')

    const dub = buildAnimeEpisodeList(episodeData, 'dub')
    assert.deepEqual(dub.map(e => e.number), [1])
    assert.equal(dub[0]?.providers[0]?.episode.id, 'watch/bee/154587/dub/anikoto-1')
  })

  it('selects the preferred provider when it has the episode', () => {
    assert.equal(selectAnimeSource(episodeData, 'sub', 1, 'sun')?.provider, 'sun')
    assert.equal(selectAnimeSource(episodeData, 'sub', 1, 'bee')?.provider, 'bee')
    assert.equal(selectAnimeSource(episodeData, 'sub', 2, 'sun')?.provider, 'sun')
    assert.equal(selectAnimeSource(episodeData, 'sub', 3, 'bee')?.provider, 'sun')
    assert.equal(selectAnimeSource(episodeData, 'dub', 2, 'bee'), null)
    assert.equal(selectAnimeSource(null, 'sub', 1), null)
  })

  it('finds the next episode in the same audio track', () => {
    assert.equal(nextAnimeEpisodeNumber(episodeData, 'sub', 1), 2)
    assert.equal(nextAnimeEpisodeNumber(episodeData, 'sub', 3), null)
    assert.equal(nextAnimeEpisodeNumber(episodeData, 'dub', 1), null)
  })
})

describe('anime wiring', () => {
  it('registers the anime provider in ids, colors, short names and defaults', () => {
    assert.ok((PROVIDER_IDS as readonly string[]).includes('anime'))
    assert.ok(PROVIDER_COLORS.anime)
    assert.equal(PROVIDER_SHORT.anime, 'anime')
    assert.ok(DEFAULT_CONFIG.providers.includes('anime'))
  })

  it('remembers the episode position keyed by the AniList id', () => {
    const key = 'anime:154587'
    let state = recordWatched(EMPTY_STATE, key, { season: null, episode: 1 })
    state = recordProgress(state, key, {
      season: null,
      episode: 1,
      positionSecs: 754,
      durationSecs: 1560,
      torrent: key,
      fileName: 'Frieren: Beyond Journey’s End E01'
    })
    const entry = lastWatchedFor(state, key)
    assert.equal(entry?.season, null)
    assert.equal(entry?.episode, 1)
    assert.equal(resumeOffer(entry, key)?.positionSecs, 754)
  })
})
/* ================================================================== *
 * Piece C: anime stream lane (hiyori StreamSource, ani-cli fallback)
 * ================================================================== */

/* ------------------------------------------------------------------ *
 * Recorded-shape fixtures (trimmed live responses, 2026-12-27)
 * ------------------------------------------------------------------ */

const LANE_EPISODES_FIXTURE: HiyoriEpisodesResponse = {
  mappings: { anilistId: 154587, malId: 52991 },
  providers: {
    bee: {
      episodes: {
        sub: [
          { id: 'watch/bee/154587/sub/anikoto-1', number: 1, title: 'The Journey’s End', duration: 1560 },
          { id: 'watch/bee/154587/sub/anikoto-2', number: 2 }
        ],
        dub: [{ id: 'watch/bee/154587/dub/anikoto-1', number: 1 }]
      }
    },
    sun: {
      episodes: {
        sub: [
          { id: 'watch/sun/154587/sub/icarus-1', number: 1, title: 'Sun title' },
          { id: 'watch/sun/154587/sub/icarus-2', number: 2 },
          { id: 'watch/sun/154587/sub/icarus-3', number: 3 }
        ]
      }
    }
  }
}

// Trimmed from a real /watch/bee/... response; the second and third active
// HLS streams are added so "every active HLS stream" is covered.
const LANE_WATCH_FIXTURE: HiyoriWatchResponse = {
  streams: [
    {
      url: 'https://cdn.example/hiyori/master.m3u8',
      type: 'hls',
      server: 'Vidstream-2',
      referer: 'https://megaplay.buzz/',
      priority: 2,
      isActive: true
    },
    {
      url: 'https://cdn.example/hiyori/dead.m3u8',
      type: 'hls',
      server: 'Dead',
      referer: 'https://megaplay.buzz/',
      priority: 1,
      isActive: false
    },
    {
      url: 'https://megaplay.buzz/stream/s-2/107257/sub',
      type: 'embed',
      server: 'Vidstream-2',
      referer: 'https://megaplay.buzz/',
      priority: 2,
      isActive: false
    },
    {
      url: 'https://cdn.example/hiyori/720.m3u8',
      type: 'hls',
      server: 'HD-2',
      quality: '720p',
      referer: 'https://megaplay.buzz/',
      priority: 3,
      isActive: true
    },
    {
      url: 'https://cdn.example/hiyori/1080.m3u8',
      type: 'hls',
      server: 'HD-1080',
      height: 1080,
      priority: 4,
      isActive: true
    }
  ],
  subtitles: [
    { file: 'https://subs.example/eng.vtt', label: 'English', default: true },
    { file: 'https://subs.example/fra.vtt', label: 'French', default: false }
  ],
  intro: { start: 0, end: 89 },
  outro: { start: 1460, end: 1500 }
}

const LANE_DUB_WATCH_FIXTURE: HiyoriWatchResponse = {
  streams: [
    {
      url: 'https://cdn.example/hiyori/dub.m3u8',
      type: 'hls',
      server: 'Vidstream-2',
      referer: 'https://megaplay.buzz/',
      priority: 1,
      isActive: true
    }
  ],
  subtitles: [],
  intro: { start: 1, end: 90 },
  outro: { start: 1450, end: 1490 }
}

const ANICLI_HELP_V524 = `
    Usage:
    ani-cli [options] [query]
    ani-cli [query] [options]

    Options:
      -c, --continue
        Continue watching from history
      -d, --download
        Download the video instead of playing it
      -S, --select-nth
        Select nth entry
      -q, --quality
        Specify the video quality
      -v, --vlc
        Use VLC to play the video
      -h, --help
        Show this help message and exit
      -e, --episode, -r, --range
        Specify the number of episodes to watch
      --dub
        Play dubbed version
`

const ANICLI_HELP_LONG_ONLY = `
    Usage:
    ani-cli [options] [query]
    Options:
      --episode <number>
        Specify the number of episodes to watch
      --select-nth <number>
        Select nth entry
      --quality <quality>
        Specify the video quality
`

const ANICLI_HELP_NO_EPISODE = `
    Usage: ani-cli [options] [query]
    Options:
      -S, --select-nth
        Select nth entry
`

// ani-cli v5.2.4 debug output: "<quality> <server> ><url>|<ref>|<origin>|<hls>|<audio>|<sub>"
const ANICLI_DEBUG_STDOUT = [
  '\x1b[2K\r\x1b[1;34mmiruro links fetched\x1b[0m',
  'All links:',
  '1080p Miruro >https://cdn.example/anicli/1080/master.m3u8|https://miruro.cx/|https://miruro.cx|1||https://subs.example/en.vtt',
  '720p Miruro >https://cdn.example/anicli/720/master.m3u8|https://miruro.cx/|https://miruro.cx|1||https://subs.example/en.vtt',
  'default Miruro >https://cdn.example/anicli/default.mp4|https://miruro.cx/|https://miruro.cx|0||',
  'Selected link:',
  'https://cdn.example/anicli/1080/master.m3u8',
  'Audio:',
  '',
  'Subtitles:',
  'https://subs.example/en.vtt'
].join('\n')

const ANICLI_DEBUG_OLD = [
  'All links:',
  '480p >https://cdn.example/old/480.m3u8',
  '720p >https://cdn.example/old/720.m3u8',
  'Selected link:',
  'https://cdn.example/old/720.m3u8',
  'Audio:',
  '',
  'Subtitles:',
  ''
].join('\n')

/* ------------------------------------------------------------------ *
 * Fixture server for hiyori (no live network)
 * ------------------------------------------------------------------ */

interface AnimeFixtureServer {
  base: string
  requests: string[]
  close(): Promise<void>
}

function startAnimeFixtureServer(): Promise<AnimeFixtureServer> {
  const state: AnimeFixtureServer = { base: '', requests: [], close: async () => {} }
  const json = (res: ServerResponse, value: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/'
    state.requests.push(url)
    if (url === '/episodes/154587') return json(res, LANE_EPISODES_FIXTURE)
    if (url === '/watch/bee/154587/sub/anikoto-1' || url === '/watch/sun/154587/sub/icarus-1') {
      return json(res, LANE_WATCH_FIXTURE)
    }
    if (url === '/watch/bee/154587/dub/anikoto-1') return json(res, LANE_DUB_WATCH_FIXTURE)
    if (url === '/episodes/999') {
      return json(res, {
        providers: { bee: { episodes: { sub: [{ id: 'watch/bee/999/sub/only', number: 1 }] } } }
      })
    }
    if (url === '/watch/bee/999/sub/only') {
      return json(res, {
        streams: [{ url: 'https://embed.example/only', type: 'embed', isActive: true }],
        subtitles: []
      })
    }
    if (url.startsWith('/episodes/')) return json(res, { error: 'boom' }, 500)
    return json(res, { error: 'not found' }, 404)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null
      state.base = `http://127.0.0.1:${addr ? addr.port : 0}`
      state.close = () =>
        new Promise<void>(done => {
          server.closeAllConnections()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}

const animeTitleFixture: TitleId = {
  kind: 'anime',
  anilistId: 154587,
  malId: 52991,
  title: 'Frieren: Beyond Journey’s End',
  year: 2023
}

describe('hiyori stream quality', () => {
  it('reads quality from stream metadata fields only when present', () => {
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', quality: '1080p' }), '1080p')
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', quality: 720 }), '720p')
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', height: 480 }), '480p')
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', server: 'HD · 1080p' }), '1080p')
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', label: '4K HDR' }), '2160p')
    assert.equal(hiyoriStreamQuality({ url: 'https://x/a.m3u8', server: 'Vidstream-2' }), undefined)
    assert.equal(hiyoriStreamQuality(null), undefined)
  })
})

describe('hiyori StreamSource', () => {
  let server: AnimeFixtureServer

  before(async () => {
    server = await startAnimeFixtureServer()
  })

  after(async () => {
    await server.close()
  })

  beforeEach(() => {
    clearHiyoriCache()
    server.requests.length = 0
  })

  it('returns every active HLS stream as a candidate, not only the first', async () => {
    const source = createHiyoriSource(server.base)
    assert.equal(source.id, 'hiyori')
    assert.equal(source.kind, 'api')
    const candidates = await source.resolve(
      { id: animeTitleFixture, episode: 1, audio: 'sub' },
      { timeoutMs: 5_000 }
    )
    // active streams only (dead + embed dropped), priority order preserved
    assert.deepEqual(candidates.map(c => c.url), [
      'https://cdn.example/hiyori/master.m3u8',
      'https://cdn.example/hiyori/720.m3u8',
      'https://cdn.example/hiyori/1080.m3u8'
    ])
    assert.deepEqual(candidates.map(c => c.label), [
      'hiyori sub',
      'hiyori 720p sub',
      'hiyori 1080p sub'
    ])
    assert.deepEqual(candidates.map(c => c.quality), [undefined, '720p', '1080p'])
    assert.ok(candidates.every(c => c.sourceId === 'hiyori' && c.language === 'sub'))

    const subtitles = [
      { url: 'https://subs.example/eng.vtt', label: 'English', language: null, default: true },
      { url: 'https://subs.example/fra.vtt', label: 'French', language: null, default: false }
    ]
    for (const candidate of candidates) {
      assert.deepEqual(candidate.subtitles, subtitles)
      assert.deepEqual(candidate.intro, { start: 0, end: 89 })
      assert.deepEqual(candidate.outro, { start: 1460, end: 1500 })
    }
    // referer carried as headers when the stream has one; none → no headers
    assert.equal(candidates[0]?.headers?.referer, 'https://megaplay.buzz/')
    assert.equal(candidates[1]?.headers?.referer, 'https://megaplay.buzz/')
    assert.equal(candidates[2]?.headers, undefined)

    assert.ok(server.requests.includes('/episodes/154587'))
    assert.ok(server.requests.includes('/watch/bee/154587/sub/anikoto-1'))
  })

  it('resolves the dub audio track through the dub episode id', async () => {
    const source = createHiyoriSource(server.base)
    const candidates = await source.resolve(
      { id: animeTitleFixture, episode: 1, audio: 'dub' },
      { timeoutMs: 5_000 }
    )
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0]?.url, 'https://cdn.example/hiyori/dub.m3u8')
    assert.equal(candidates[0]?.label, 'hiyori dub')
    assert.equal(candidates[0]?.language, 'dub')
    assert.ok(server.requests.includes('/watch/bee/154587/dub/anikoto-1'))
  })

  it('returns [] when ids are unusable, streams are missing or upstream fails', async () => {
    const source = createHiyoriSource(server.base)
    assert.deepEqual(
      await source.resolve({ id: { kind: 'anime', title: 'No id' }, episode: 1 }, { timeoutMs: 2_000 }),
      []
    )
    assert.deepEqual(await source.resolve({ id: animeTitleFixture, episode: 0 }, { timeoutMs: 2_000 }), [])
    // no active HLS stream
    assert.deepEqual(
      await source.resolve(
        { id: { kind: 'anime', anilistId: 999, title: 'No streams' }, episode: 1, audio: 'sub' },
        { timeoutMs: 3_000 }
      ),
      []
    )
    // upstream 500
    assert.deepEqual(
      await source.resolve(
        { id: { kind: 'anime', anilistId: 500, title: 'Broken' }, episode: 1, audio: 'sub' },
        { timeoutMs: 3_000 }
      ),
      []
    )
    // unreachable upstream
    const dead = createHiyoriSource('http://127.0.0.1:1')
    assert.deepEqual(
      await dead.resolve({ id: animeTitleFixture, episode: 1, audio: 'sub' }, { timeoutMs: 500 }),
      []
    )
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(
      await source.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000, signal: controller.signal }),
      []
    )
  })

  it('keeps resolveAnimeStream() behaviour (first stream row) and error rows', async () => {
    clearHiyoriCache()
    const row = await resolveAnimeStream({
      anilistId: 154587,
      title: 'Frieren: Beyond Journey’s End',
      episode: 1,
      episodeTitle: 'Fallback title',
      audio: 'sub',
      baseUrl: server.base
    })
    assert.equal(row.id, 'anime:154587:sub:1:bee')
    assert.equal(row.provider, 'anime')
    assert.equal(row.anime, true)
    assert.equal(row.streamUrl, 'https://cdn.example/hiyori/master.m3u8')
    assert.equal(row.referer, 'https://megaplay.buzz/')
    assert.equal(row.subtitles?.length, 2)
    assert.deepEqual(row.intro, { start: 0, end: 89 })
    assert.deepEqual(row.outro, { start: 1460, end: 1500 })
    assert.equal(row.animeProvider, 'bee')
    assert.equal(row.animeWatchId, 'watch/bee/154587/sub/anikoto-1')
    assert.equal(row.episodeTitle, 'The Journey’s End')
    assert.equal(row.episodeDurationSecs, 1560)
    assert.equal(row.malId, 52991)
    assert.equal(row.streamError, undefined)

    const missing = await resolveAnimeStream({
      anilistId: 154587,
      title: 'Frieren',
      episode: 99,
      audio: 'sub',
      baseUrl: server.base
    })
    assert.match(missing.streamError ?? '', /no sub episode 99 for Frieren/)
    assert.equal(missing.streamUrl, undefined)

    const broken = await resolveAnimeStream({
      anilistId: 500,
      title: 'Broken',
      episode: 1,
      audio: 'sub',
      baseUrl: server.base
    })
    assert.match(broken.streamError ?? '', /HTTP 500/)
  })
})

describe('ani-cli parsers', () => {
  it('normalizes quality tokens', () => {
    assert.equal(normalizeAniCliQuality('1080p'), '1080p')
    assert.equal(normalizeAniCliQuality('720'), '720p')
    assert.equal(normalizeAniCliQuality('default'), undefined)
    assert.equal(normalizeAniCliQuality('best'), undefined)
    assert.equal(normalizeAniCliQuality(''), undefined)
  })

  it('parses rich and old link lines', () => {
    const rich = parseAniCliLinkLine(
      '1080p Miruro >https://cdn.example/1080/master.m3u8|https://miruro.cx/|https://miruro.cx|1||https://subs.example/en.vtt'
    )
    assert.deepEqual(rich, {
      url: 'https://cdn.example/1080/master.m3u8',
      quality: '1080p',
      server: 'Miruro',
      referer: 'https://miruro.cx/',
      subtitle: 'https://subs.example/en.vtt'
    })
    const old = parseAniCliLinkLine('720p >https://cdn.example/720.m3u8')
    assert.deepEqual(old, { url: 'https://cdn.example/720.m3u8', quality: '720p' })
    assert.equal(parseAniCliLinkLine('not a link'), null)
    assert.equal(parseAniCliLinkLine('1080p Miruro >ftp://nope'), null)
  })

  it('parses the v5.2.4 debug output with sections', () => {
    const parsed = parseAniCliDebug(ANICLI_DEBUG_STDOUT)
    assert.deepEqual(parsed.links.map(l => l.url), [
      'https://cdn.example/anicli/1080/master.m3u8',
      'https://cdn.example/anicli/720/master.m3u8',
      'https://cdn.example/anicli/default.mp4'
    ])
    assert.deepEqual(parsed.links.map(l => l.quality), ['1080p', '720p', undefined])
    assert.equal(parsed.links[0]?.referer, 'https://miruro.cx/')
    assert.equal(parsed.links[0]?.subtitle, 'https://subs.example/en.vtt')
    assert.equal(parsed.links[2]?.subtitle, undefined)
    assert.equal(parsed.selected, 'https://cdn.example/anicli/1080/master.m3u8')
    assert.deepEqual(parsed.subtitles, ['https://subs.example/en.vtt'])
  })

  it('parses old output, selected-only output and garbage', () => {
    const old = parseAniCliDebug(ANICLI_DEBUG_OLD)
    assert.deepEqual(old.links.map(l => l.url), [
      'https://cdn.example/old/480.m3u8',
      'https://cdn.example/old/720.m3u8'
    ])
    assert.equal(old.selected, 'https://cdn.example/old/720.m3u8')
    assert.deepEqual(old.subtitles, [])

    const only = parseAniCliDebug('All links:\nSelected link:\nhttps://cdn.example/only.m3u8\nAudio:\nSubtitles:\n')
    assert.deepEqual(only.links, [{ url: 'https://cdn.example/only.m3u8' }])

    assert.deepEqual(parseAniCliDebug('No sources found for sub!\n'), {
      links: [],
      subtitles: []
    })
    assert.deepEqual(parseAniCliDebug(''), { links: [], subtitles: [] })
  })

  it('reads flags from --help', () => {
    assert.deepEqual(parseAniCliHelp(ANICLI_HELP_V524), {
      episodeShort: true,
      episodeLong: true,
      rangeShort: true,
      rangeLong: true,
      selectNthShort: true,
      selectNthLong: true,
      dub: true,
      qualityShort: true,
      qualityLong: true
    })
    const longOnly = parseAniCliHelp(ANICLI_HELP_LONG_ONLY)
    assert.equal(longOnly.episodeShort, false)
    assert.equal(longOnly.episodeLong, true)
    assert.equal(longOnly.selectNthShort, false)
    assert.equal(longOnly.selectNthLong, true)
    assert.equal(longOnly.dub, false)
    const noEpisode = parseAniCliHelp(ANICLI_HELP_NO_EPISODE)
    assert.equal(noEpisode.selectNthShort, true)
    assert.equal(noEpisode.episodeShort, false)
    assert.equal(noEpisode.episodeLong, false)
  })

  it('builds argv for current and alternate flag sets', () => {
    const v524 = parseAniCliHelp(ANICLI_HELP_V524)
    assert.deepEqual(
      buildAniCliArgs(v524, { query: '  Frieren  ', episode: 1, audio: 'sub' }),
      ['-e', '1', '-S', '1', 'Frieren']
    )
    assert.deepEqual(
      buildAniCliArgs(v524, { query: 'Frieren', episode: 5, audio: 'dub', selectNth: 2 }),
      ['-e', '5', '-S', '2', '--dub', 'Frieren']
    )
    // unknown help → assume the current flags
    assert.deepEqual(
      buildAniCliArgs(null, { query: 'Frieren', episode: 2, audio: 'dub' }),
      ['-e', '2', '-S', '1', '--dub', 'Frieren']
    )
    // long-only help
    const longOnly = parseAniCliHelp(ANICLI_HELP_LONG_ONLY)
    assert.deepEqual(
      buildAniCliArgs(longOnly, { query: 'Frieren', episode: 3, audio: 'sub' }),
      ['--episode', '3', '--select-nth', '1', 'Frieren']
    )
    // dub requested but the installed version has no --dub
    assert.equal(buildAniCliArgs(longOnly, { query: 'Frieren', episode: 3, audio: 'dub' }), null)
    // no episode flag at all → refuse (never open a menu)
    assert.equal(
      buildAniCliArgs(parseAniCliHelp(ANICLI_HELP_NO_EPISODE), { query: 'Frieren', episode: 1, audio: 'sub' }),
      null
    )
    // range flag fallback when only -r/--range exists
    const rangeOnly = parseAniCliHelp('Options:\n  -r, --range <ep>\n  -S, --select-nth <n>\n')
    assert.deepEqual(
      buildAniCliArgs(rangeOnly, { query: 'Frieren', episode: 4, audio: 'sub' }),
      ['-r', '4', '-S', '1', 'Frieren']
    )
    assert.equal(buildAniCliArgs(v524, { query: '   ', episode: 1, audio: 'sub' }), null)
    assert.equal(buildAniCliArgs(v524, { query: 'Frieren', episode: 0, audio: 'sub' }), null)
    assert.equal(buildAniCliArgs(v524, { query: 'Frieren', episode: 1, audio: 'sub', selectNth: 0 }), null)
  })
})

describe('ani-cli StreamSource', () => {
  beforeEach(() => {
    resetAniCliCache()
  })

  interface RecordedCall {
    command: string
    args: string[]
    timeoutMs: number
    env: NodeJS.ProcessEnv
  }

  type FakeRun = (
    command: string,
    args: string[],
    opts: { timeoutMs: number; env: NodeJS.ProcessEnv }
  ) => Promise<{ stdout: string; stderr: string } | null>

  function fakeRunner(
    calls: RecordedCall[],
    helpText: string | null,
    stdout: string | null = ANICLI_DEBUG_STDOUT
  ): FakeRun {
    return async (command, args, opts) => {
      calls.push({ command, args, timeoutMs: opts.timeoutMs, env: opts.env })
      if (args[0] === '--help') return helpText === null ? null : { stdout: helpText, stderr: '' }
      return stdout === null ? null : { stdout, stderr: '' }
    }
  }

  it('runs ani-cli non-interactively with ANI_CLI_PLAYER=debug and parses every link', async () => {
    const calls: RecordedCall[] = []
    const source = createAniCliSource({
      find: () => '/opt/bin/ani-cli',
      run: fakeRunner(calls, ANICLI_HELP_V524)
    })
    assert.equal(source.id, 'anicli')
    const candidates = await source.resolve(
      { id: animeTitleFixture, episode: 1, audio: 'sub' },
      { timeoutMs: 5_000 }
    )
    // --help probed once, then the resolve call
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0]?.args, ['--help'])
    assert.deepEqual(calls[1]?.args, ['-e', '1', '-S', '1', 'Frieren: Beyond Journey’s End'])
    assert.equal(calls[1]?.command, '/opt/bin/ani-cli')
    assert.equal(calls[1]?.env.ANI_CLI_PLAYER, 'debug')
    assert.equal(calls[1]?.env.ANI_CLI_MENU, 'cat')
    assert.equal(calls[1]?.env.ANI_CLI_LOG, '0')
    assert.ok((calls[1]?.timeoutMs ?? 0) > 0 && (calls[1]?.timeoutMs ?? 0) <= 5_000)

    assert.deepEqual(candidates.map(c => c.url), [
      'https://cdn.example/anicli/1080/master.m3u8',
      'https://cdn.example/anicli/720/master.m3u8',
      'https://cdn.example/anicli/default.mp4'
    ])
    assert.deepEqual(candidates.map(c => c.label), ['anicli 1080p sub', 'anicli 720p sub', 'anicli Miruro sub'])
    assert.deepEqual(candidates.map(c => c.quality), ['1080p', '720p', undefined])
    assert.ok(candidates.every(c => c.sourceId === 'anicli'))
    assert.ok(candidates.every(c => c.language === 'sub'))
    assert.equal(candidates[0]?.headers?.referer, 'https://miruro.cx/')
    assert.deepEqual(candidates[0]?.subtitles, [{ url: 'https://subs.example/en.vtt', label: 'Subtitles' }])
    // line without its own sub falls back to the Subtitles: section
    assert.deepEqual(candidates[2]?.subtitles, [{ url: 'https://subs.example/en.vtt', label: 'Subtitles' }])
    assert.equal(candidates[2]?.headers?.referer, 'https://miruro.cx/')

    // second resolve: --help is memoized, dub passes --dub
    const dub = await source.resolve(
      { id: animeTitleFixture, episode: 2, audio: 'dub' },
      { timeoutMs: 5_000 }
    )
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2]?.args, ['-e', '2', '-S', '1', '--dub', 'Frieren: Beyond Journey’s End'])
    assert.equal(dub[0]?.label, 'anicli 1080p dub')
    assert.equal(dub[0]?.language, 'dub')
  })

  it('adapts to a version with long flags only and refuses unsupported requests', async () => {
    const calls: RecordedCall[] = []
    const source = createAniCliSource({
      find: () => '/opt/bin/ani-cli-long',
      run: fakeRunner(calls, ANICLI_HELP_LONG_ONLY)
    })
    const candidates = await source.resolve(
      { id: animeTitleFixture, episode: 3, audio: 'sub' },
      { timeoutMs: 5_000 }
    )
    assert.equal(candidates.length, 3)
    assert.deepEqual(calls.map(c => c.args), [
      ['--help'],
      ['--episode', '3', '--select-nth', '1', 'Frieren: Beyond Journey’s End']
    ])
    // dub on this version cannot be expressed → no second process, [] result
    const dub = await source.resolve(
      { id: animeTitleFixture, episode: 3, audio: 'dub' },
      { timeoutMs: 5_000 }
    )
    assert.deepEqual(dub, [])
    assert.equal(calls.length, 2)
  })

  it('returns [] without spawning when ani-cli is missing, flags are unusable or the run fails', async () => {
    const calls: RecordedCall[] = []
    const missing = createAniCliSource({
      find: () => null,
      run: fakeRunner(calls, ANICLI_HELP_V524)
    })
    assert.deepEqual(await missing.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000 }), [])
    assert.equal(calls.length, 0)

    const noEpisodeCalls: RecordedCall[] = []
    const noEpisode = createAniCliSource({
      find: () => '/opt/bin/ani-cli-noep',
      run: fakeRunner(noEpisodeCalls, ANICLI_HELP_NO_EPISODE)
    })
    assert.deepEqual(await noEpisode.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000 }), [])
    assert.deepEqual(noEpisodeCalls.map(c => c.args), [['--help']])

    const failingCalls: RecordedCall[] = []
    const failing = createAniCliSource({
      find: () => '/opt/bin/ani-cli-fail',
      run: fakeRunner(failingCalls, ANICLI_HELP_V524, null)
    })
    assert.deepEqual(await failing.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000 }), [])
    assert.equal(failingCalls.length, 2)

    const emptyCalls: RecordedCall[] = []
    const empty = createAniCliSource({
      find: () => '/opt/bin/ani-cli-empty',
      run: fakeRunner(emptyCalls, null, null)
    })
    assert.deepEqual(await empty.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000 }), [])

    const unusedCalls: RecordedCall[] = []
    const source = createAniCliSource({
      bin: '/opt/bin/ani-cli-x',
      run: fakeRunner(unusedCalls, ANICLI_HELP_V524)
    })
    // unusable ids / episode never spawn the process
    assert.deepEqual(await source.resolve({ id: animeTitleFixture, episode: 0 }, { timeoutMs: 2_000 }), [])
    assert.deepEqual(await source.resolve({ id: { kind: 'anime', title: '  ' }, episode: 1 }, { timeoutMs: 2_000 }), [])
    assert.equal(unusedCalls.length, 0)

    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(
      await source.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000, signal: controller.signal }),
      []
    )
    assert.equal(unusedCalls.length, 0)
  })

  it('passes selectNth and returns [] when ani-cli prints no links', async () => {
    const calls: RecordedCall[] = []
    const source = createAniCliSource({
      bin: '/opt/bin/ani-cli-nth',
      run: fakeRunner(calls, ANICLI_HELP_V524, 'All links:\nSelected link:\nAudio:\nSubtitles:\n'),
      selectNth: 2
    })
    const result = await source.resolve({ id: animeTitleFixture, episode: 1 }, { timeoutMs: 2_000 })
    assert.deepEqual(result, [])
    assert.deepEqual(calls[1]?.args, ['-e', '1', '-S', '2', 'Frieren: Beyond Journey’s End'])
  })
})

describe('anime-sources wiring', () => {
  it('builds the canonical anime TitleId', () => {
    assert.deepEqual(animeTitleId({ anilistId: 154587, title: 'Frieren', year: 2023 }), {
      kind: 'anime',
      anilistId: 154587,
      title: 'Frieren',
      year: 2023
    })
    assert.deepEqual(animeTitleId({ anilistId: 1, malId: 2, title: 'X' }), {
      kind: 'anime',
      anilistId: 1,
      malId: 2,
      title: 'X'
    })
  })

  it('registers anime and movie/TV sources in the shared registry', () => {
    assert.deepEqual([...ANIME_STREAM_SOURCE_IDS], ['hiyori', 'anicli'])
    registerAnimeStreamSources()
    let ids = listStreamSources().map(s => s.id)
    assert.ok(ids.includes('hiyori'))
    assert.ok(ids.includes('anicli'))
    // idempotent
    registerAnimeStreamSources()
    const count = listStreamSources().length
    registerEveryStreamSource()
    ids = listStreamSources().map(s => s.id)
    for (const id of ['vidsrc', 'twoembed', 'autoembed', 'hiyori', 'anicli']) assert.ok(ids.includes(id))
    registerEveryStreamSource()
    assert.equal(listStreamSources().length, count + 3)
  })

  it('resolves episode candidates through the registry with the anime TitleId', async () => {
    const seen: Array<{ id: TitleId; episode?: number; audio?: AudioTrack }> = []
    registerStreamSource({
      id: 'test-anime-fixture',
      label: 'fixture',
      kind: 'api',
      async resolve(input): Promise<StreamCandidate[]> {
        seen.push({ id: input.id, episode: input.episode, audio: input.audio })
        return [
          {
            sourceId: 'test-anime-fixture',
            label: 'fixture 1080p sub',
            url: 'https://cdn.example/fixture.m3u8',
            quality: '1080p'
          }
        ]
      }
    })
    const candidates = await resolveAnimeCandidates({
      anilistId: 154587,
      malId: 52991,
      title: 'Frieren',
      year: 2023,
      episode: 3,
      audio: 'sub',
      sources: ['test-anime-fixture'],
      timeoutMs: 2_000
    })
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0]?.sourceId, 'test-anime-fixture')
    assert.deepEqual(seen, [
      {
        id: { kind: 'anime', anilistId: 154587, malId: 52991, title: 'Frieren', year: 2023 },
        episode: 3,
        audio: 'sub'
      }
    ])

    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(
      await resolveAnimeCandidates({
        anilistId: 154587,
        title: 'Frieren',
        episode: 1,
        audio: 'sub',
        sources: ['test-anime-fixture'],
        signal: controller.signal
      }),
      []
    )
    assert.equal(seen.length, 1)
  })
})
