import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDirectPlaybackSpec,
  buildDirectStats,
  buildSkipScriptOpts,
  directMediaTitle,
  directSkipNote
} from '../src/utils/direct.js'
import { buildResultRows } from '../src/ui/results.js'
import type { SearchResult } from '../src/types.js'
import { toTvResult } from '../src/utils/tv.js'

const animeRow: SearchResult = {
  id: 'anime:154587:sub:1:bee',
  provider: 'anime',
  title: 'Frieren: Beyond Journey’s End',
  seeders: 0,
  leechers: 0,
  sizeBytes: 0,
  quality: {},
  anime: true,
  anilistId: 154587,
  malId: 52991,
  episodeNumber: 1,
  audio: 'sub',
  streamUrl: 'https://cdn.example/master.m3u8',
  referer: 'https://megaplay.buzz/',
  subtitles: [{ url: 'https://subs.example/eng.vtt', label: 'English', default: true }],
  intro: { start: 0, end: 89 },
  outro: { start: 1460, end: 1549 },
  animeProvider: 'bee',
  episodeDurationSecs: 1560
}

describe('direct stream helpers', () => {
  it('builds the media title and skip script opts', () => {
    assert.equal(directMediaTitle(animeRow), 'Frieren: Beyond Journey’s End S01E01')
    assert.equal(
      buildSkipScriptOpts(animeRow.intro, animeRow.outro),
      'skip-op_start=0,skip-op_end=89,skip-ed_start=1460,skip-ed_end=1549'
    )
    assert.equal(buildSkipScriptOpts({ start: 1.5, end: 2 }), 'skip-op_start=1.5,skip-op_end=2')
    assert.equal(buildSkipScriptOpts(null, null), null)
  })

  it('builds a playback spec with referer and default subtitle', () => {
    const spec = buildDirectPlaybackSpec(animeRow)
    assert.equal(spec?.url, animeRow.streamUrl)
    assert.equal(spec?.referer, 'https://megaplay.buzz/')
    assert.equal(spec?.subtitleUrl, 'https://subs.example/eng.vtt')
    assert.equal(spec?.title, 'Frieren: Beyond Journey’s End S01E01')
    assert.equal(buildDirectPlaybackSpec({ ...animeRow, streamUrl: undefined }), null)
  })

  it('builds direct stats without faking torrent numbers', () => {
    const stats = buildDirectStats(animeRow)
    assert.equal(stats.backend, 'api')
    assert.equal(stats.phase, 'streaming')
    assert.equal(stats.direct?.title, animeRow.title)
    assert.equal(stats.direct?.episode, 1)
    assert.equal(stats.direct?.audio, 'sub')
    assert.equal(stats.direct?.provider, 'bee')
    assert.equal(stats.direct?.referer, 'https://megaplay.buzz/')
    assert.equal(stats.progress, 0)
    assert.equal(stats.peers, 0)
    assert.equal(stats.url, null)
  })

  it('adds a skip-script note only when skip times exist and the script is missing', () => {
    assert.match(directSkipNote(animeRow, false) ?? '', /ani-skip/)
    assert.equal(directSkipNote(animeRow, true), undefined)
    assert.equal(directSkipNote({ ...animeRow, intro: null, outro: null }, false), undefined)
  })
})

describe('buildResultRows', () => {
  it('puts anime shows, torrent series and movies in one typed list', () => {
    const show: SearchResult = toTvResult({
      id: 't1',
      provider: 'nyaa',
      title: 'Breaking Bad S01E01 1080p',
      seeders: 20,
      leechers: 1,
      sizeBytes: 1_000_000,
      quality: {},
      media: { kind: 'episode', confidence: 0.95 }
    })
    const movie: SearchResult = {
      id: 'm1',
      provider: 'piratebay',
      title: 'Oppenheimer 2023 1080p BluRay',
      seeders: 50,
      leechers: 2,
      sizeBytes: 2_000_000,
      quality: {},
      media: { kind: 'movie', confidence: 0.9 }
    }
    const animeShow: SearchResult = {
      id: 'anime:154587',
      provider: 'anime',
      title: 'Frieren',
      seeders: 0,
      leechers: 0,
      sizeBytes: 0,
      quality: {},
      anime: true,
      anilistId: 154587
    }
    const rows = buildResultRows([show, movie, animeShow])
    assert.deepEqual(rows.map(r => r.kind), ['anime', 'series', 'movie'])
    assert.equal(rows[0]?.kind === 'anime' ? rows[0].result.anilistId : 0, 154587)
    assert.equal(rows[1]?.kind === 'series' ? rows[1].summary.show : '', 'Breaking Bad')
    assert.equal(rows[2]?.kind === 'movie' ? rows[2].result.id : '', 'm1')
  })
})
