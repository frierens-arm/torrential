import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.js'
import { PROVIDER_COLORS, PROVIDER_IDS, PROVIDER_SHORT } from '../src/constants.js'
import { EMPTY_STATE, lastWatchedFor, recordProgress, recordWatched } from '../src/utils/state.js'
import { resumeOffer } from '../src/utils/resume.js'
import {
  animeShowRow,
  buildAnimeEpisodeList,
  nextAnimeEpisodeNumber,
  parseAniSkip,
  pickDefaultSubtitle,
  pickHlsStreams,
  pickSubtitles,
  selectAnimeSource,
  toSkipRange,
  type HiyoriEpisodesResponse,
  type HiyoriStream
} from '../src/utils/hiyori.js'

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
