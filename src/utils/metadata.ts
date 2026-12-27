/**
 * Title identity metadata — keyless, free, no account.
 *
 * Maps a search row from either lane onto one canonical TitleId so the
 * torrent lane and the stream lane can point at the same title:
 *
 *  - anime rows already carry an `anilistId`; a missing `malId` is looked up
 *    through the AniList GraphQL API;
 *  - torrent movie/series rows use their parsed show name + release year to
 *    ask Cinemeta (the Stremio metadata addon) for the matching IMDb id.
 *
 * Nothing here throws on a network failure: identifyTitle() returns null and
 * the TUI can show "no ID". Only metadata and ID mappings are cached (in
 * state.json through utils/state.ts) — never stream URLs.
 */

import { fetchJson, fetchText } from './http.js'
import { cacheTitleId, getCachedTitleId, type SessionState } from './state.js'
import { USER_AGENT } from '../constants.js'
import { cleanShowName, parseTvTitle } from './tv.js'
import type { SearchResult, TitleId } from '../types.js'

export const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
export const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co'
export const METADATA_TIMEOUT_MS = 8_000

/** Upper bound accepted from a metadata endpoint (guards against huge bodies). */
const MAX_RESPONSE_CHARS = 2_000_000
/** In-memory memo so repeated lookups in one session skip the network. */
const MEMO_LIMIT = 200

export interface MetadataOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Endpoint overrides — used by tests to point at recorded fixtures. */
  cinemetaBase?: string
  anilistUrl?: string
}

export interface CinemetaHit {
  imdb: string
  title: string
  year?: number
  kind: 'movie' | 'series'
}

export interface CinemetaEpisode {
  season: number
  episode: number
  title?: string
  /** Cinemeta video id (for example "tt0903747:1:1"). */
  videoId?: string
}

export interface CinemetaMeta {
  imdb: string
  kind: 'movie' | 'series'
  title: string
  year?: number
  /** Episode list for series; undefined for movies. */
  episodes?: CinemetaEpisode[]
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

/** Lowercase, accent-free, punctuation-free text for title matching. */
export function normalizeTitle(text: string): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** URL/key safe slug for a title ("Breaking Bad" → "breaking-bad"). */
export function slugifyTitle(text: string): string {
  return normalizeTitle(text).replace(/\s+/g, '-')
}

/**
 * First plausible release year in a title. Future-looking numbers (for
 * example "Blade Runner 2049") are skipped so the real year (2017) wins.
 */
export function parseReleaseYear(title: string, now = new Date()): number | undefined {
  const maxYear = now.getFullYear() + 2
  for (const match of (title ?? '').matchAll(/\b(19\d{2}|20\d{2})\b/g)) {
    const year = Number.parseInt(match[1], 10)
    if (year >= 1900 && year <= maxYear) return year
  }
  return undefined
}

const MOVIE_TAG_RE =
  /\b(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-dl|webrip|web|hdrip|dvdrip|brrip|bdrip|x264|x265|h\.?264|h\.?265|hevc|avc|aac\d?|ac3|eac3|dts|remux|proper|repack|extended|unrated)\b/i

/**
 * Clean movie name from a release title: cut before the release year or the
 * first quality/source tag, then tidy like a show name.
 */
export function cleanMovieTitle(title: string, now = new Date()): string {
  const raw = (title ?? '').replace(/\s+/g, ' ').trim()
  if (raw.length === 0) return ''
  let cut = raw.length
  const year = parseReleaseYear(raw, now)
  if (year !== undefined) {
    const at = raw.search(new RegExp(`\\b${year}\\b`))
    if (at >= 0) cut = Math.min(cut, at)
  }
  const tag = MOVIE_TAG_RE.exec(raw)
  if (tag && tag.index >= 0) cut = Math.min(cut, tag.index)
  const head = raw.slice(0, cut).replace(/[\s\-–_:,;·|([{]+$/g, '').trim()
  return cleanShowName(head.length > 0 ? head : raw)
}

/** True for a stream-lane anime row (as opposed to a torrent row). */
export function isAnimeResult(result: SearchResult): boolean {
  return (
    result.anime === true ||
    result.provider === 'anime' ||
    (typeof result.anilistId === 'number' && Number.isFinite(result.anilistId))
  )
}

/** Canonical kind of a torrent search row. */
export function resultKind(result: SearchResult): 'movie' | 'series' {
  const media = result.media?.kind
  if (media === 'episode' || media === 'season-pack') return 'series'
  if (media === 'movie') return 'movie'
  if (result.show !== undefined || result.scope !== undefined) return 'series'
  return 'movie'
}

/**
 * Stable cache key for one search row ("movie:oppenheimer:2023",
 * "series:breaking-bad:2008", "anime:154587"). Used as the state.json
 * `titles` map key so both lanes hit the same mapping.
 */
export function titleKey(result: SearchResult): string {
  if (isAnimeResult(result)) {
    if (typeof result.anilistId === 'number' && Number.isFinite(result.anilistId) && result.anilistId > 0) {
      return `anime:${result.anilistId}`
    }
    return `anime:${slugifyTitle(result.title) || 'unknown'}`
  }
  const kind = resultKind(result)
  const name =
    kind === 'series'
      ? result.show ?? parseTvTitle(result.title).show ?? result.title
      : cleanMovieTitle(result.title)
  const slug = slugifyTitle(name) || slugifyTitle(result.title) || 'unknown'
  const year = parseReleaseYear(result.title)
  return `${kind}:${slug}${year !== undefined ? `:${year}` : ''}`
}

function parseYearValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1900 && value <= 2100) {
    return value
  }
  if (typeof value === 'string') {
    const match = /\b(19\d{2}|20\d{2})\b/.exec(value)
    if (match) {
      const year = Number.parseInt(match[1], 10)
      if (year >= 1900 && year <= 2100) return year
    }
  }
  return undefined
}

/** Parse a Cinemeta catalog search response into normalized hits. */
export function parseCinemetaSearch(json: unknown, kind: 'movie' | 'series'): CinemetaHit[] {
  const metas = (json as { metas?: unknown } | null)?.metas
  if (!Array.isArray(metas)) return []
  const hits: CinemetaHit[] = []
  for (const entry of metas) {
    if (typeof entry !== 'object' || entry === null) continue
    const raw = entry as Record<string, unknown>
    const id = typeof raw.imdb_id === 'string' ? raw.imdb_id.trim() : typeof raw.id === 'string' ? raw.id.trim() : ''
    const title = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!/^tt\d{5,}$/i.test(id) || title.length === 0) continue
    const type = raw.type === 'series' ? 'series' : raw.type === 'movie' ? 'movie' : kind
    if (type !== kind) continue
    const year = parseYearValue(raw.releaseInfo) ?? parseYearValue(raw.year)
    hits.push({ imdb: id.toLowerCase(), title, kind, ...(year !== undefined ? { year } : {}) })
  }
  return hits
}

function nameScore(query: string, candidate: string): number {
  if (!query || !candidate) return 0
  if (candidate === query) return 100
  if (candidate.startsWith(query + ' ') || query.startsWith(candidate + ' ')) return 70
  if (candidate.includes(query) || query.includes(candidate)) return 55
  const qTokens = new Set(query.split(' ').filter(Boolean))
  const cTokens = new Set(candidate.split(' ').filter(Boolean))
  const shared = [...qTokens].filter(t => cTokens.has(t)).length
  const union = new Set([...qTokens, ...cTokens]).size
  const jaccard = union > 0 ? shared / union : 0
  return jaccard >= 0.6 ? Math.round(jaccard * 50) : 0
}

/**
 * Pick the Cinemeta hit that matches a cleaned title (+ optional year).
 * Returns null when no hit shares enough of the name — a wrong ID is worse
 * than no ID.
 */
export function pickCinemetaHit(
  hits: readonly CinemetaHit[],
  title: string,
  year?: number
): CinemetaHit | null {
  const query = normalizeTitle(title)
  if (query.length === 0) return null
  let best: CinemetaHit | null = null
  let bestScore = 0
  for (const hit of hits) {
    const score = nameScore(query, normalizeTitle(hit.title))
    if (score === 0) continue
    let total = score
    if (year !== undefined && hit.year !== undefined) {
      const diff = Math.abs(hit.year - year)
      if (diff === 0) total += 30
      else if (diff === 1) total += 15
      else if (diff <= 2) total += 5
      else total -= 25
    }
    if (total > bestScore) {
      best = hit
      bestScore = total
    }
  }
  return bestScore > 0 ? best : null
}

/** Parse a Cinemeta meta response (movie or series with episode list). */
export function parseCinemetaMeta(json: unknown): CinemetaMeta | null {
  const meta = (json as { meta?: unknown } | null)?.meta
  if (typeof meta !== 'object' || meta === null) return null
  const raw = meta as Record<string, unknown>
  const kind = raw.type === 'series' ? 'series' : raw.type === 'movie' ? 'movie' : null
  if (!kind) return null
  const imdbRaw = typeof raw.imdb_id === 'string' ? raw.imdb_id : typeof raw.id === 'string' ? raw.id : ''
  const imdb = imdbRaw.trim().toLowerCase()
  const title = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!/^tt\d{5,}$/.test(imdb) || title.length === 0) return null
  const year = parseYearValue(raw.year) ?? parseYearValue(raw.releaseInfo)
  const out: CinemetaMeta = { imdb, kind, title, ...(year !== undefined ? { year } : {}) }
  if (kind === 'series') {
    const episodes: CinemetaEpisode[] = []
    if (Array.isArray(raw.videos)) {
      for (const entry of raw.videos) {
        if (typeof entry !== 'object' || entry === null) continue
        const video = entry as Record<string, unknown>
        const season = typeof video.season === 'number' ? video.season : NaN
        const episode = typeof video.number === 'number' ? video.number : typeof video.episode === 'number' ? video.episode : NaN
        if (!Number.isFinite(season) || !Number.isFinite(episode) || season < 0 || episode < 0) continue
        const item: CinemetaEpisode = { season, episode }
        if (typeof video.name === 'string' && video.name.trim().length > 0) item.title = video.name.trim()
        if (typeof video.id === 'string' && video.id.trim().length > 0) item.videoId = video.id.trim()
        episodes.push(item)
      }
    }
    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode)
    out.episodes = episodes
  }
  return out
}

/** Parse `data.Media.idMal` out of an AniList GraphQL response. */
export function parseAniListMalId(json: unknown): number | null {
  const media = (json as { data?: { Media?: unknown } } | null)?.data?.Media
  if (typeof media !== 'object' || media === null) return null
  const idMal = (media as Record<string, unknown>).idMal
  return typeof idMal === 'number' && Number.isInteger(idMal) && idMal > 0 ? idMal : null
}

/* ------------------------------------------------------------------ *
 * Network calls (never throw)
 * ------------------------------------------------------------------ */

function cinemetaBase(opts: MetadataOptions): string {
  return (opts.cinemetaBase ?? CINEMETA_BASE).replace(/\/+$/, '')
}

function anilistUrl(opts: MetadataOptions): string {
  return opts.anilistUrl ?? ANILIST_GRAPHQL_URL
}

function timeoutOf(opts: MetadataOptions): number {
  const value = opts.timeoutMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : METADATA_TIMEOUT_MS
}

/** Cinemeta catalog search for a movie or series title. */
export async function searchCinemeta(
  kind: 'movie' | 'series',
  query: string,
  opts: MetadataOptions = {}
): Promise<CinemetaHit[]> {
  const clean = query.trim()
  if (clean.length === 0) return []
  try {
    const url = `${cinemetaBase(opts)}/catalog/${kind}/top/search=${encodeURIComponent(clean)}.json`
    const text = await fetchText(url, { timeoutMs: timeoutOf(opts), signal: opts.signal })
    if (text.length > MAX_RESPONSE_CHARS) return []
    return parseCinemetaSearch(JSON.parse(text) as unknown, kind)
  } catch {
    return []
  }
}

/** Cinemeta meta by IMDb id: name, year and (for series) the episode list. */
export async function getCinemetaMeta(
  kind: 'movie' | 'series',
  imdb: string,
  opts: MetadataOptions = {}
): Promise<CinemetaMeta | null> {
  const id = imdb.trim().toLowerCase()
  if (!/^tt\d{5,}$/.test(id)) return null
  try {
    const url = `${cinemetaBase(opts)}/meta/${kind}/${encodeURIComponent(id)}.json`
    const json = await fetchJson<unknown>(url, { timeoutMs: timeoutOf(opts), signal: opts.signal })
    return parseCinemetaMeta(json)
  } catch {
    return null
  }
}

async function postJson(url: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw new Error('aborted')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const forward = (): void => controller.abort()
  signal?.addEventListener('abort', forward, { once: true })
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': USER_AGENT
      },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: controller.signal
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    if (text.length > MAX_RESPONSE_CHARS) throw new Error('response too large')
    return JSON.parse(text) as unknown
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forward)
  }
}

const MAL_QUERY =
  'query ($id: Int) { Media(id: $id, type: ANIME) { id idMal title { romaji english } seasonYear format } }'

/** AniList id → MyAnimeList id, or null when AniList has no mapping. */
export async function lookupMalId(anilistId: number, opts: MetadataOptions = {}): Promise<number | null> {
  if (!Number.isInteger(anilistId) || anilistId <= 0) return null
  try {
    const json = await postJson(
      anilistUrl(opts),
      { query: MAL_QUERY, variables: { id: anilistId } },
      timeoutOf(opts),
      opts.signal
    )
    return parseAniListMalId(json)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * identifyTitle
 * ------------------------------------------------------------------ */

const titleMemo = new Map<string, TitleId>()

function remember(key: string, id: TitleId): void {
  if (titleMemo.has(key)) titleMemo.delete(key)
  titleMemo.set(key, { ...id })
  while (titleMemo.size > MEMO_LIMIT) {
    const oldest = titleMemo.keys().next().value
    if (oldest === undefined) break
    titleMemo.delete(oldest)
  }
}

/** Drop the in-memory memo (used by tests). */
export function clearMetadataCache(): void {
  titleMemo.clear()
}

async function identifyAnime(result: SearchResult, opts: MetadataOptions): Promise<TitleId | null> {
  const anilistId =
    typeof result.anilistId === 'number' && Number.isFinite(result.anilistId) && result.anilistId > 0
      ? Math.trunc(result.anilistId)
      : null
  if (anilistId === null) return null
  const id: TitleId = { kind: 'anime', anilistId, title: result.title }
  if (typeof result.malId === 'number' && Number.isFinite(result.malId) && result.malId > 0) {
    id.malId = Math.trunc(result.malId)
  }
  if (typeof result.animeYear === 'number' && Number.isFinite(result.animeYear) && result.animeYear > 0) {
    id.year = Math.trunc(result.animeYear)
  }
  const key = titleKey(result)
  if (id.malId === undefined) {
    const memo = titleMemo.get(key)
    if (memo?.malId !== undefined) {
      id.malId = memo.malId
    } else {
      const malId = await lookupMalId(anilistId, opts)
      if (malId !== null) id.malId = malId
    }
  }
  if (!opts.signal?.aborted) remember(key, id)
  return id
}

/**
 * Map one search row onto a canonical TitleId. Anime rows map directly from
 * their AniList id (looking up a missing MAL id); torrent movie/series rows
 * ask Cinemeta with the parsed show name + year. Never throws: any network
 * failure returns null ("no ID").
 */
export async function identifyTitle(
  result: SearchResult,
  opts: MetadataOptions = {}
): Promise<TitleId | null> {
  try {
    if (!result || typeof result !== 'object') return null
    if (opts.signal?.aborted) return null
    if (isAnimeResult(result)) return await identifyAnime(result, opts)

    const key = titleKey(result)
    const memo = titleMemo.get(key)
    if (memo) return { ...memo }

    const kind = resultKind(result)
    const title =
      kind === 'series'
        ? result.show ?? parseTvTitle(result.title).show ?? ''
        : cleanMovieTitle(result.title)
    if (normalizeTitle(title).length < 2) return null
    const year = parseReleaseYear(result.title)
    const hits = await searchCinemeta(kind, title, opts)
    if (opts.signal?.aborted) return null
    const hit = pickCinemetaHit(hits, title, year)
    if (!hit) return null
    const id: TitleId = {
      kind,
      imdb: hit.imdb,
      title: hit.title,
      ...(hit.year !== undefined ? { year: hit.year } : {})
    }
    remember(key, id)
    return { ...id }
  } catch {
    return null
  }
}

/**
 * identifyTitle() backed by the state.json `titles` cache: returns the cached
 * mapping when present, otherwise resolves it (and the updated state to save).
 * The returned state is the SAME object when nothing new was learned.
 */
export async function identifyTitleCached(
  result: SearchResult,
  state: SessionState,
  opts: MetadataOptions = {}
): Promise<{ id: TitleId | null; state: SessionState }> {
  try {
    const key = titleKey(result)
    const cached = getCachedTitleId(state, key)
    if (cached) return { id: cached, state }
    const id = await identifyTitle(result, opts)
    if (!id) return { id: null, state }
    return { id, state: cacheTitleId(state, key, id) }
  } catch {
    return { id: null, state }
  }
}
