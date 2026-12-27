import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  cleanMovieTitle,
  clearMetadataCache,
  getCinemetaMeta,
  identifyTitle,
  identifyTitleCached,
  lookupMalId,
  normalizeTitle,
  parseAniListMalId,
  parseCinemetaMeta,
  parseCinemetaSearch,
  parseReleaseYear,
  pickCinemetaHit,
  searchCinemeta,
  slugifyTitle,
  titleKey
} from '../src/utils/metadata.js'
import {
  EMPTY_STATE,
  TITLE_CACHE_LIMIT,
  cacheTitleId,
  getCachedTitleId,
  loadState,
  normalizeState,
  saveState
} from '../src/utils/state.js'
import type { SearchResult } from '../src/types.js'

/* ------------------------------------------------------------------ *
 * Recorded fixtures (trimmed live responses, 2026-12-27)
 * ------------------------------------------------------------------ */

const SEARCH_MOVIE_FIXTURE = {
  metas: [
    {
      id: 'tt15398776',
      imdb_id: 'tt15398776',
      type: 'movie',
      name: 'Oppenheimer',
      releaseInfo: '2023',
      poster: 'https://images.metahub.space/poster/small/tt15398776/img'
    },
    {
      id: 'tt27192512',
      imdb_id: 'tt27192512',
      type: 'movie',
      name: 'Oppenheimer: The Real Story',
      releaseInfo: '2023'
    },
    {
      id: 'tt28218062',
      imdb_id: 'tt28218062',
      type: 'movie',
      name: 'To End All War: Oppenheimer & the Atomic Bomb',
      releaseInfo: '2023'
    }
  ]
}

const SEARCH_SERIES_FIXTURE = {
  metas: [
    {
      id: 'tt0903747',
      imdb_id: 'tt0903747',
      type: 'series',
      name: 'Breaking Bad',
      releaseInfo: '2008'
    },
    {
      id: 'tt2387761',
      imdb_id: 'tt2387761',
      type: 'series',
      name: 'Breaking Bad: Original Minisodes',
      releaseInfo: '2009'
    }
  ]
}

const META_MOVIE_FIXTURE = {
  meta: {
    id: 'tt0816692',
    imdb_id: 'tt0816692',
    type: 'movie',
    name: 'Interstellar',
    year: '2014',
    releaseInfo: '2014',
    moviedb_id: 157336
  }
}

const META_SERIES_FIXTURE = {
  meta: {
    id: 'tt0903747',
    imdb_id: 'tt0903747',
    type: 'series',
    name: 'Breaking Bad',
    year: '2008–2013',
    releaseInfo: '2008–2013',
    moviedb_id: 1396,
    videos: [
      {
        name: "Cat's in the Bag...",
        season: 1,
        number: 2,
        id: 'tt0903747:1:2',
        episode: 2,
        released: '2008-01-27T05:00:00.000Z'
      },
      {
        name: 'Pilot',
        season: 1,
        number: 1,
        id: 'tt0903747:1:1',
        episode: 1,
        released: '2008-01-21T05:00:00.000Z'
      },
      { name: 'Special', season: 0, number: 1, id: 'tt0903747:0:1', episode: 1 }
    ]
  }
}

const ANILIST_MAL_FIXTURE = {
  data: {
    Media: {
      id: 154587,
      idMal: 52991,
      title: { romaji: 'Sousou no Frieren', english: 'Frieren: Beyond Journey’s End' },
      seasonYear: 2023,
      format: 'TV'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Local fixture server (no live network)
 * ------------------------------------------------------------------ */

interface FixtureServer {
  base: string
  requests: Array<{ method: string; url: string }>
  failNext: boolean
  close(): Promise<void>
}

function startFixtureServer(): Promise<FixtureServer> {
  const state: FixtureServer = {
    base: '',
    requests: [],
    failNext: false,
    close: async () => {}
  }
  const server = http.createServer((req, res) => {
    const raw = req.url ?? '/'
    state.requests.push({ method: req.method ?? 'GET', url: raw })
    if (state.failNext) {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('upstream down')
      return
    }
    const url = decodeURIComponent(raw)
    const json = (value: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const lower = url.toLowerCase()
    if (lower.startsWith('/catalog/movie/top/search=oppenheimer')) {
      json(SEARCH_MOVIE_FIXTURE)
      return
    }
    if (lower.startsWith('/catalog/series/top/search=breaking bad')) {
      json(SEARCH_SERIES_FIXTURE)
      return
    }
    if (url.startsWith('/catalog/')) {
      json({ metas: [] })
      return
    }
    if (url === '/meta/movie/tt0816692.json') {
      json(META_MOVIE_FIXTURE)
      return
    }
    if (url === '/meta/series/tt0903747.json') {
      json(META_SERIES_FIXTURE)
      return
    }
    if (url === '/graphql' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            variables?: { id?: number }
          }
          if (body.variables?.id === 154587) json(ANILIST_MAL_FIXTURE)
          else json({ data: { Media: { id: body.variables?.id, idMal: null } } })
        } catch {
          res.writeHead(400)
          res.end()
        }
      })
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null
      const port = addr ? addr.port : 0
      state.base = `http://127.0.0.1:${port}`
      state.close = () =>
        new Promise<void>(done => {
          server.closeAllConnections()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}

function searchRow(overrides: Partial<SearchResult>): SearchResult {
  return {
    id: 'row-1',
    provider: 'piratebay',
    title: 'Oppenheimer 2023 1080p BluRay x264',
    seeders: 10,
    leechers: 1,
    sizeBytes: 1_000_000,
    quality: {},
    ...overrides
  }
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

describe('metadata helpers', () => {
  it('normalizes titles and slugs', () => {
    assert.equal(normalizeTitle('Frieren: Beyond Journey’s End'), 'frieren beyond journey s end')
    assert.equal(normalizeTitle('Dune: Part Two'), normalizeTitle('Dune Part Two!'))
    assert.equal(normalizeTitle('A & B'), 'a and b')
    assert.equal(slugifyTitle('Breaking Bad'), 'breaking-bad')
    assert.equal(slugifyTitle('  Oppenheimer: The Real Story '), 'oppenheimer-the-real-story')
  })

  it('reads the release year and skips future-looking numbers', () => {
    const now = new Date('2026-12-27T00:00:00Z')
    assert.equal(parseReleaseYear('Oppenheimer 2023 1080p BluRay', now), 2023)
    assert.equal(parseReleaseYear('Dune Part Two (2024) 1080p', now), 2024)
    assert.equal(parseReleaseYear('Blade Runner 2049 2017 1080p', now), 2017)
    assert.equal(parseReleaseYear('Breaking Bad S01E01 720p', now), undefined)
  })

  it('cleans a movie name out of a release title', () => {
    const now = new Date('2026-12-27T00:00:00Z')
    assert.equal(cleanMovieTitle('Oppenheimer 2023 1080p BluRay x264', now), 'Oppenheimer')
    assert.equal(cleanMovieTitle('Dune Part Two (2024) 1080p', now), 'Dune Part Two')
    assert.equal(cleanMovieTitle('Blade Runner 2049 2017 1080p', now), 'Blade Runner 2049')
    assert.equal(cleanMovieTitle('Sintel 1080p WEB-DL', now), 'Sintel')
    assert.equal(cleanMovieTitle('Interstellar', now), 'Interstellar')
  })

  it('builds stable title keys for both lanes', () => {
    assert.equal(
      titleKey(searchRow({ title: 'Oppenheimer 2023 1080p BluRay x264' })),
      'movie:oppenheimer:2023'
    )
    assert.equal(
      titleKey(
        searchRow({
          title: 'Breaking Bad S01E01 720p',
          show: 'Breaking Bad',
          scope: { kind: 'episode', season: 1, episode: 1 }
        })
      ),
      'series:breaking-bad'
    )
    assert.equal(
      titleKey(
        searchRow({
          title: 'Breaking Bad (2008) S01E01 720p',
          show: 'Breaking Bad',
          scope: { kind: 'episode', season: 1, episode: 1 }
        })
      ),
      'series:breaking-bad:2008'
    )
    assert.equal(
      titleKey(
        searchRow({
          provider: 'anime',
          title: 'Frieren: Beyond Journey’s End',
          anime: true,
          anilistId: 154587,
          animeYear: 2023
        })
      ),
      'anime:154587'
    )
    assert.equal(titleKey(searchRow({ title: 'Interstellar', provider: 'nyaa' })), 'movie:interstellar')
  })

  it('parses Cinemeta search hits and picks the best match', () => {
    const hits = parseCinemetaSearch(SEARCH_MOVIE_FIXTURE, 'movie')
    assert.equal(hits.length, 3)
    assert.deepEqual(hits[0], {
      imdb: 'tt15398776',
      title: 'Oppenheimer',
      kind: 'movie',
      year: 2023
    })
    assert.equal(pickCinemetaHit(hits, 'Oppenheimer', 2023)?.imdb, 'tt15398776')
    // a wrong kind in the payload is ignored
    assert.deepEqual(parseCinemetaSearch(META_SERIES_FIXTURE, 'movie'), [])
    // nothing similar → no ID instead of a wrong one
    assert.equal(pickCinemetaHit(hits, 'Completely Different Film', 1999), null)
    assert.equal(pickCinemetaHit([], 'Oppenheimer'), null)
    assert.equal(pickCinemetaHit(hits, '   '), null)
  })

  it('parses Cinemeta meta with the sorted episode list', () => {
    const meta = parseCinemetaMeta(META_SERIES_FIXTURE)
    assert.equal(meta?.imdb, 'tt0903747')
    assert.equal(meta?.kind, 'series')
    assert.equal(meta?.title, 'Breaking Bad')
    assert.equal(meta?.year, 2008)
    assert.deepEqual(meta?.episodes, [
      { season: 0, episode: 1, title: 'Special', videoId: 'tt0903747:0:1' },
      { season: 1, episode: 1, title: 'Pilot', videoId: 'tt0903747:1:1' },
      { season: 1, episode: 2, title: "Cat's in the Bag...", videoId: 'tt0903747:1:2' }
    ])

    const movie = parseCinemetaMeta(META_MOVIE_FIXTURE)
    assert.equal(movie?.imdb, 'tt0816692')
    assert.equal(movie?.kind, 'movie')
    assert.equal(movie?.title, 'Interstellar')
    assert.equal(movie?.year, 2014)
    assert.equal(movie?.episodes, undefined)
    assert.equal(parseCinemetaMeta({ meta: { id: 'bad', name: 'x', type: 'movie' } }), null)
    assert.equal(parseCinemetaMeta(null), null)
  })

  it('parses the AniList MAL id', () => {
    assert.equal(parseAniListMalId(ANILIST_MAL_FIXTURE), 52991)
    assert.equal(parseAniListMalId({ data: { Media: { idMal: null } } }), null)
    assert.equal(parseAniListMalId({ errors: [{ message: 'Not Found' }] }), null)
    assert.equal(parseAniListMalId(null), null)
  })
})

/* ------------------------------------------------------------------ *
 * Network lookups against the fixture server
 * ------------------------------------------------------------------ */

describe('metadata lookups', () => {
  let server: FixtureServer

  before(async () => {
    server = await startFixtureServer()
  })

  after(async () => {
    await server.close()
  })

  beforeEach(() => {
    clearMetadataCache()
    server.requests.length = 0
    server.failNext = false
  })

  const opts = () => ({ cinemetaBase: server.base, anilistUrl: `${server.base}/graphql` })

  it('searches Cinemeta and loads meta by id', async () => {
    const hits = await searchCinemeta('movie', 'Oppenheimer', opts())
    assert.equal(hits[0]?.imdb, 'tt15398776')
    const seriesHits = await searchCinemeta('series', 'Breaking Bad', opts())
    assert.equal(seriesHits[0]?.imdb, 'tt0903747')

    const movie = await getCinemetaMeta('movie', 'tt0816692', opts())
    assert.equal(movie?.title, 'Interstellar')
    assert.equal(movie?.year, 2014)
    const show = await getCinemetaMeta('series', 'tt0903747', opts())
    assert.equal(show?.episodes?.length, 3)
    assert.equal(await getCinemetaMeta('movie', 'not-an-id', opts()), null)
    assert.equal(await getCinemetaMeta('movie', 'tt9999999', opts()), null)
  })

  it('looks up the missing MAL id through AniList', async () => {
    assert.equal(await lookupMalId(154587, opts()), 52991)
    assert.equal(await lookupMalId(424242, opts()), null)
    assert.equal(await lookupMalId(0, opts()), null)
  })

  it('never throws on upstream failures', async () => {
    server.failNext = true
    assert.deepEqual(await searchCinemeta('movie', 'Oppenheimer', opts()), [])
    assert.equal(await getCinemetaMeta('movie', 'tt0816692', opts()), null)
    assert.equal(await lookupMalId(154587, opts()), null)
    server.failNext = false

    // closed port → fetch failure, still null/[] and no throw
    const dead = { cinemetaBase: 'http://127.0.0.1:1', anilistUrl: 'http://127.0.0.1:1/graphql', timeoutMs: 300 }
    assert.deepEqual(await searchCinemeta('movie', 'Oppenheimer', dead), [])
    assert.equal(await getCinemetaMeta('movie', 'tt0816692', dead), null)
    assert.equal(await lookupMalId(154587, dead), null)
  })

  it('identifies a torrent movie row through Cinemeta', async () => {
    const id = await identifyTitle(searchRow({}), opts())
    assert.deepEqual(id, { kind: 'movie', imdb: 'tt15398776', title: 'Oppenheimer', year: 2023 })
    assert.equal(titleKey(searchRow({})), 'movie:oppenheimer:2023')
  })

  it('identifies a torrent series row through Cinemeta', async () => {
    const row = searchRow({
      title: 'Breaking Bad S01E01 720p',
      show: 'Breaking Bad',
      scope: { kind: 'episode', season: 1, episode: 1 },
      media: { kind: 'episode', confidence: 0.95 }
    })
    const id = await identifyTitle(row, opts())
    assert.deepEqual(id, { kind: 'series', imdb: 'tt0903747', title: 'Breaking Bad', year: 2008 })
  })

  it('maps anime rows directly and fills a missing MAL id', async () => {
    const row = searchRow({
      provider: 'anime',
      title: 'Frieren: Beyond Journey’s End',
      anime: true,
      anilistId: 154587,
      animeYear: 2023
    })
    const id = await identifyTitle(row, opts())
    assert.deepEqual(id, {
      kind: 'anime',
      anilistId: 154587,
      malId: 52991,
      title: 'Frieren: Beyond Journey’s End',
      year: 2023
    })
    assert.ok(server.requests.some(r => r.url === '/graphql'))
  })

  it('does not call AniList when the anime row already has a MAL id', async () => {
    const row = searchRow({
      provider: 'anime',
      title: 'Frieren',
      anime: true,
      anilistId: 154587,
      malId: 52991
    })
    const id = await identifyTitle(row, opts())
    assert.equal(id?.malId, 52991)
    assert.equal(server.requests.length, 0)
  })

  it('returns null for rows with no usable identity or a failed lookup', async () => {
    assert.equal(await identifyTitle(searchRow({ title: '   ', media: { kind: 'movie', confidence: 1 } }), opts()), null)
    server.failNext = true
    assert.equal(await identifyTitle(searchRow({ title: 'Oppenheimer 2023 1080p' }), opts()), null)
    server.failNext = false
    const controller = new AbortController()
    controller.abort()
    assert.equal(await identifyTitle(searchRow({}), { ...opts(), signal: controller.signal }), null)
  })

  it('uses and updates the state.json title cache', async () => {
    const row = searchRow({})
    let state = EMPTY_STATE
    const first = await identifyTitleCached(row, state, opts())
    assert.equal(first.id?.imdb, 'tt15398776')
    assert.notEqual(first.state, state)
    state = first.state
    assert.equal(getCachedTitleId(state, 'movie:oppenheimer:2023')?.imdb, 'tt15398776')

    // second call is served from the state cache without any request
    server.requests.length = 0
    const second = await identifyTitleCached(row, state, opts())
    assert.deepEqual(second.id, first.id)
    assert.equal(second.state, state)
    assert.equal(server.requests.length, 0)
  })
})

/* ------------------------------------------------------------------ *
 * state.json title cache
 * ------------------------------------------------------------------ */

describe('state title cache', () => {
  it('loads an old state.json without titles and drops corrupt mappings', () => {
    const old = normalizeState({ history: [], watched: {} })
    assert.deepEqual(old.titles, {})
    assert.deepEqual(old, EMPTY_STATE)
    const kept = normalizeState({ history: ['sintel'], watched: {} })
    assert.deepEqual(kept.titles, {})

    const raw = {
      titles: {
        'movie:oppenheimer:2023': {
          kind: 'movie',
          imdb: 'tt15398776',
          title: 'Oppenheimer',
          year: 2023
        },
        'anime:154587': {
          kind: 'anime',
          anilistId: 154587,
          malId: 52991,
          title: 'Frieren',
          year: 2023
        },
        'broken:kind': { kind: 'tv', title: 'Nope' },
        'broken:title': { kind: 'movie', title: '  ' },
        'broken:value': 'nope'
      }
    }
    const state = normalizeState(raw)
    assert.equal(Object.keys(state.titles).length, 2)
    assert.equal(state.titles['movie:oppenheimer:2023']?.imdb, 'tt15398776')
    assert.equal(state.titles['anime:154587']?.malId, 52991)
  })

  it('re-caching the same mapping is a no-op; a changed mapping moves newest', () => {
    const id = { kind: 'movie' as const, imdb: 'tt15398776', title: 'Oppenheimer', year: 2023 }
    let state = cacheTitleId(EMPTY_STATE, 'movie:oppenheimer:2023', id)
    assert.equal(state.titles['movie:oppenheimer:2023']?.imdb, 'tt15398776')
    assert.equal(cacheTitleId(state, 'movie:oppenheimer:2023', id), state)
    assert.equal(cacheTitleId(EMPTY_STATE, '   ', id), EMPTY_STATE)

    const changed = cacheTitleId(state, 'movie:oppenheimer:2023', { ...id, year: 2024 })
    assert.equal(changed.titles['movie:oppenheimer:2023']?.year, 2024)
    assert.equal(state.titles['movie:oppenheimer:2023']?.year, 2023)
    assert.equal(getCachedTitleId(changed, 'missing'), null)
  })

  it('caps the map size, keeping the newest mappings', () => {
    let state = EMPTY_STATE
    for (let i = 0; i < TITLE_CACHE_LIMIT + 10; i++) {
      state = cacheTitleId(state, `movie:film-${i}`, { kind: 'movie', title: `Film ${i}`, imdb: `tt0000${i}` })
    }
    assert.equal(Object.keys(state.titles).length, TITLE_CACHE_LIMIT)
    assert.equal(getCachedTitleId(state, 'movie:film-0'), null)
    assert.equal(getCachedTitleId(state, `movie:film-${TITLE_CACHE_LIMIT + 9}`)?.title, `Film ${TITLE_CACHE_LIMIT + 9}`)

    // an oversized file is capped on load too
    const titles: Record<string, unknown> = {}
    for (let i = 0; i < TITLE_CACHE_LIMIT + 5; i++) {
      titles[`movie:f-${i}`] = { kind: 'movie', title: `F ${i}` }
    }
    const loaded = normalizeState({ titles })
    assert.equal(Object.keys(loaded.titles).length, TITLE_CACHE_LIMIT)
    assert.ok(!('movie:f-0' in loaded.titles))
  })

  it('round-trips through saveState/loadState atomically with the rest of state.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-title-cache-'))
    const file = path.join(dir, 'state.json')
    const state = cacheTitleId(
      { ...EMPTY_STATE, history: ['breaking bad'] },
      'series:breaking-bad:2008',
      { kind: 'series', imdb: 'tt0903747', title: 'Breaking Bad', year: 2008 }
    )
    assert.equal(saveState(state, file), true)
    const loaded = loadState(file)
    assert.deepEqual(loaded.history, ['breaking bad'])
    assert.equal(loaded.titles['series:breaking-bad:2008']?.imdb, 'tt0903747')
    assert.deepEqual(fs.readdirSync(dir), ['state.json'])
  })
})
