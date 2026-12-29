/**
 * Hiyori streaming API client + pure row/stream builders.
 *
 * hiyori (https://api.hiyori.tv) is an unofficial third-party service: it
 * exposes AniList search, episode mappings and direct HLS streams. The base
 * URL lives in HIYORI_API_BASE so it is easy to change.
 *
 * Every HLS playlist, its variant playlists, segments and subtitle VTTs require
 * the stream's Referer header (without it the CDN answers 403). The referer is
 * carried on the resolved SearchResult row all the way to the player call.
 */

import type { AudioTrack, SearchResult, SkipRange, StreamSubtitle } from '../types.js'
import { fetchJson } from './http.js'
import { pad2 } from './tv.js'

/** Single place to change the unofficial streaming API base URL. */
export const HIYORI_API_BASE = 'https://api.hiyori.tv'

/** AniSkip is the fallback when the watch response has no intro/outro. */
export const ANISKIP_API_BASE = 'https://api.aniskip.com'

/* ------------------------------------------------------------------ *
 * Raw API shapes (all fields optional — the service is unofficial)
 * ------------------------------------------------------------------ */

export interface HiyoriTitle {
  romaji?: string | null
  english?: string | null
  native?: string | null
}

export interface HiyoriSearchShow {
  id: number
  title?: HiyoriTitle | null
  format?: string | null
  seasonYear?: number | null
  episodes?: number | null
  startDate?: { year?: number | null } | null
  status?: string | null
}

export interface HiyoriSearchResponse {
  page?: number
  perPage?: number
  total?: number
  hasNextPage?: boolean
  results?: HiyoriSearchShow[]
}

export interface HiyoriEpisode {
  id: string
  number: number
  title?: string | null
  audio?: string | null
  duration?: number | null
}

export interface HiyoriProviderEntry {
  meta?: { id?: string }
  episodes?: {
    sub?: HiyoriEpisode[]
    dub?: HiyoriEpisode[]
  }
}

export interface HiyoriMappings {
  anilistId?: number
  malId?: number | null
  title?: string | null
  episodes?: number | null
  format?: string | null
}

export interface HiyoriEpisodesResponse {
  mappings?: HiyoriMappings
  providers?: Record<string, HiyoriProviderEntry>
}

export interface HiyoriStream {
  url: string
  type?: string
  server?: string
  referer?: string
  priority?: number
  isActive?: boolean
  /** Optional quality metadata when the unofficial API provides it. */
  quality?: string | number | null
  height?: number | null
  label?: string | null
}

export interface HiyoriSubtitle {
  file: string
  label?: string
  kind?: string
  default?: boolean
  language?: string | null
  format?: string
}

export interface HiyoriRange {
  start?: number
  end?: number
}

export interface HiyoriWatchResponse {
  streams?: HiyoriStream[]
  subtitles?: HiyoriSubtitle[]
  intro?: HiyoriRange | null
  outro?: HiyoriRange | null
}

export interface AniSkipResponse {
  found?: boolean
  results?: Array<{
    interval?: { startTime?: number; endTime?: number }
    skipType?: string
  }>
}

export interface ApiOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Alternate API base (tests point this at fixtures); defaults to HIYORI_API_BASE. */
  baseUrl?: string
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value)
}

/**
 * Quality advertised by a stream's metadata: `quality` ("1080p" / 1080),
 * `height` (1080), or a resolution tucked into `label` / `server`
 * ("Server · 720p"). Undefined when the stream does not say.
 */
export function hiyoriStreamQuality(stream: HiyoriStream | null | undefined): string | undefined {
  if (!stream) return undefined
  const text = [stream.quality, stream.height, stream.label, stream.server]
    .filter(v => v !== null && v !== undefined)
    .map(v => String(v))
  for (const value of text) {
    const match = /\b(2160|1440|1080|720|480|360|240)\s*p?\b/i.exec(value)
    if (match) return `${match[1]}p`
    if (/\b(4k|uhd)\b/i.test(value)) return '2160p'
  }
  return undefined
}

/**
 * Dead streams never become candidates: `isActive === false` and any
 * non-HLS type (embed, …) are dropped. The rest are sorted by priority
 * (lower number = tried first).
 */
export function pickHlsStreams(streams: HiyoriStream[] | undefined | null): HiyoriStream[] {
  if (!Array.isArray(streams)) return []
  return streams
    .filter(s => s && isHttpUrl(s.url))
    .filter(s => s.isActive !== false)
    .filter(s => (s.type ?? '').toLowerCase() === 'hls')
    .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
}

/** Normalize the API's subtitle list into the shared VTT track shape. */
export function pickSubtitles(subtitles: HiyoriSubtitle[] | undefined | null): StreamSubtitle[] {
  if (!Array.isArray(subtitles)) return []
  return subtitles
    .filter(s => s && isHttpUrl(s.file))
    .map(s => ({
      url: s.file,
      label: (s.label ?? 'Subtitles').trim() || 'Subtitles',
      language: s.language ?? null,
      default: s.default === true
    }))
}

/** Pick the subtitle track the player should load by default. */
export function pickDefaultSubtitle(subtitles: StreamSubtitle[]): StreamSubtitle | null {
  return (
    subtitles.find(s => s.default) ??
    subtitles.find(s => /english/i.test(s.label)) ??
    subtitles[0] ??
    null
  )
}

/** Validate an intro/outro range from the API. */
export function toSkipRange(raw: HiyoriRange | null | undefined): SkipRange | null {
  if (!raw || typeof raw !== 'object') return null
  const start = raw.start
  const end = raw.end
  if (typeof start !== 'number' || typeof end !== 'number') return null
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start < 0 || end <= start) return null
  return { start, end }
}

/** Merge AniSkip results into intro/outro windows. */
export function parseAniSkip(data: AniSkipResponse | null | undefined): {
  intro: SkipRange | null
  outro: SkipRange | null
} {
  let intro: SkipRange | null = null
  let outro: SkipRange | null = null
  if (!data?.found || !Array.isArray(data.results)) return { intro, outro }
  for (const item of data.results) {
    const start = item.interval?.startTime
    const end = item.interval?.endTime
    if (typeof start !== 'number' || typeof end !== 'number') continue
    const range = toSkipRange({ start, end })
    if (!range) continue
    if (item.skipType === 'op' && !intro) intro = range
    if (item.skipType === 'ed' && !outro) outro = range
  }
  return { intro, outro }
}

/** Display title for an anime search result. */
export function animeTitle(show: HiyoriSearchShow): string {
  const title = show.title?.english || show.title?.romaji || show.title?.native
  return (title ?? `AniList ${show.id}`).trim()
}

/** Turn one /search row into a SearchResult the unified results list shows. */
export function animeShowRow(show: HiyoriSearchShow): SearchResult {
  const title = animeTitle(show)
  const year = show.seasonYear ?? show.startDate?.year ?? undefined
  const format = show.format ?? undefined
  const episodes = typeof show.episodes === 'number' && show.episodes > 0 ? show.episodes : undefined
  return {
    id: `anime:${show.id}`,
    provider: 'anime',
    title,
    seeders: 0,
    leechers: 0,
    sizeBytes: 0,
    quality: {},
    anime: true,
    anilistId: show.id,
    animeFormat: format,
    animeYear: typeof year === 'number' ? year : undefined,
    episodeCount: episodes
  }
}

/** One episode row on the anime episode screen, merged across providers. */
export interface AnimeEpisodeEntry {
  number: number
  title: string
  providers: Array<{ provider: string; episode: HiyoriEpisode }>
}

/**
 * Build the episode list for one audio track. Providers are merged by episode
 * number, in provider insertion order, so the first provider that has the
 * episode is the default source. Episodes without the requested audio are
 * dropped (a dub toggle only shows episodes that actually exist in dub).
 */
export function buildAnimeEpisodeList(
  data: HiyoriEpisodesResponse | null | undefined,
  audio: AudioTrack
): AnimeEpisodeEntry[] {
  const byNumber = new Map<number, AnimeEpisodeEntry>()
  const providers = data?.providers ?? {}
  for (const [providerKey, entry] of Object.entries(providers)) {
    const list = entry?.episodes?.[audio]
    if (!Array.isArray(list)) continue
    for (const ep of list) {
      if (!ep || typeof ep.number !== 'number' || !Number.isFinite(ep.number) || !ep.id) continue
      const existing = byNumber.get(ep.number)
      if (existing) {
        if (!existing.providers.some(p => p.provider === providerKey)) {
          existing.providers.push({ provider: providerKey, episode: ep })
        }
        if (!existing.title && ep.title) existing.title = ep.title
      } else {
        byNumber.set(ep.number, {
          number: ep.number,
          title: ep.title ?? '',
          providers: [{ provider: providerKey, episode: ep }]
        })
      }
    }
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number)
}

/**
 * Choose the provider + episode for a wanted episode. A preferred provider
 * (the one the session was already using) wins when it has the episode;
 * otherwise the first provider in the list that has it is used.
 */
export function selectAnimeSource(
  data: HiyoriEpisodesResponse | null | undefined,
  audio: AudioTrack,
  episodeNumber: number,
  preferredProvider?: string
): { provider: string; episode: HiyoriEpisode } | null {
  const entry = buildAnimeEpisodeList(data, audio).find(e => e.number === episodeNumber)
  if (!entry || entry.providers.length === 0) return null
  if (preferredProvider) {
    const preferred = entry.providers.find(p => p.provider === preferredProvider)
    if (preferred) return preferred
  }
  return entry.providers[0]
}

/** Next episode number that has the chosen audio, or null at the end. */
export function nextAnimeEpisodeNumber(
  data: HiyoriEpisodesResponse | null | undefined,
  audio: AudioTrack,
  currentEpisode: number
): number | null {
  const next = buildAnimeEpisodeList(data, audio).find(e => e.number > currentEpisode)
  return next ? next.number : null
}

export function animeEpisodeLabel(episode: number): string {
  return `E${pad2(episode)}`
}

/** Row used when a direct stream cannot be resolved (never throws). */
export function animeErrorRow(input: ResolveAnimeStreamInput, message: string): SearchResult {
  return {
    id: `anime:${input.anilistId}:${input.audio}:${input.episode}:error`,
    provider: 'anime',
    title: input.title,
    seeders: 0,
    leechers: 0,
    sizeBytes: 0,
    quality: {},
    anime: true,
    anilistId: input.anilistId,
    malId: input.malId,
    episodeNumber: input.episode,
    audio: input.audio,
    streamError: message
  }
}

/* ------------------------------------------------------------------ *
 * API calls
 * ------------------------------------------------------------------ */

const EPISODES_TTL_MS = 5 * 60_000
const episodesCache = new Map<string, { data: HiyoriEpisodesResponse; at: number }>()

function apiBaseOf(opts: ApiOptions = {}): string {
  return (opts.baseUrl ?? HIYORI_API_BASE).replace(/\/+$/, '')
}

function episodesCacheKey(base: string, anilistId: number): string {
  return `${base}|${anilistId}`
}

/** Drop cached episode lists (used by tests). */
export function clearHiyoriCache(): void {
  episodesCache.clear()
}

/** Cached episode/mapping response, if a recent one is in memory. */
export function cachedAnimeEpisodes(
  anilistId: number,
  baseUrl: string = HIYORI_API_BASE
): HiyoriEpisodesResponse | null {
  const key = episodesCacheKey(baseUrl.replace(/\/+$/, ''), anilistId)
  const hit = episodesCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > EPISODES_TTL_MS) {
    episodesCache.delete(key)
    return null
  }
  return hit.data
}

export async function searchAnime(
  query: string,
  opts: ApiOptions & { perPage?: number } = {}
): Promise<HiyoriSearchResponse> {
  const perPage = Math.max(1, Math.min(25, opts.perPage ?? 8))
  const url = `${apiBaseOf(opts)}/search?query=${encodeURIComponent(query)}&per_page=${perPage}`
  const response = await fetchJson<HiyoriSearchResponse>(url, {
    timeoutMs: opts.timeoutMs ?? 12_000,
    signal: opts.signal
  })
  return {
    ...response,
    results: Array.isArray(response?.results) ? response.results : []
  }
}

export async function getAnimeEpisodes(
  anilistId: number,
  opts: ApiOptions = {}
): Promise<HiyoriEpisodesResponse> {
  const base = apiBaseOf(opts)
  const cached = cachedAnimeEpisodes(anilistId, base)
  if (cached) return cached
  const data = await fetchJson<HiyoriEpisodesResponse>(`${base}/episodes/${anilistId}`, {
    timeoutMs: opts.timeoutMs ?? 12_000,
    signal: opts.signal
  })
  if (data && typeof data === 'object') {
    episodesCache.set(episodesCacheKey(base, anilistId), { data, at: Date.now() })
  }
  return data ?? {}
}

export async function getAnimeWatch(watchId: string, opts: ApiOptions = {}): Promise<HiyoriWatchResponse> {
  const clean = watchId.replace(/^\/+/, '')
  const path = clean.startsWith('watch/') ? clean : `watch/${clean}`
  const data = await fetchJson<HiyoriWatchResponse>(`${apiBaseOf(opts)}/${path}`, {
    timeoutMs: opts.timeoutMs ?? 12_000,
    signal: opts.signal
  })
  return data ?? {}
}

/**
 * AniSkip fallback for skip times.
 * GET /v2/skip-times/<malId>/<ep>?types[]=op&types[]=ed&episodeLength=0
 */
export async function fetchAniSkip(malId: number, episode: number, opts: ApiOptions = {}): Promise<{
  intro: SkipRange | null
  outro: SkipRange | null
}> {
  const url = `${ANISKIP_API_BASE}/v2/skip-times/${malId}/${episode}?types[]=op&types[]=ed&episodeLength=0`
  const data = await fetchJson<AniSkipResponse>(url, {
    timeoutMs: opts.timeoutMs ?? 5_000,
    signal: opts.signal
  })
  return parseAniSkip(data)
}

/* ------------------------------------------------------------------ *
 * Stream resolution
 * ------------------------------------------------------------------ */

export interface ResolveAnimeStreamInput {
  anilistId: number
  malId?: number
  title: string
  episode: number
  episodeTitle?: string
  audio: AudioTrack
  /** Prefer the provider the session already used (next-episode continuity). */
  provider?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** Alternate API base (tests point this at fixtures); defaults to HIYORI_API_BASE. */
  baseUrl?: string
}

/** Everything one hiyori episode lookup yields, before picking a stream. */
export interface ResolvedHiyoriEpisode {
  provider: string
  watchId: string
  malId?: number
  episodeTitle?: string
  episodeDurationSecs?: number
  /** Every active HLS stream, priority-sorted (never just the first). */
  streams: HiyoriStream[]
  subtitles: StreamSubtitle[]
  intro: SkipRange | null
  outro: SkipRange | null
}

export type HiyoriEpisodeResult =
  | { ok: true; data: ResolvedHiyoriEpisode }
  | { ok: false; error: string }

/**
 * Shared hiyori episode resolution: episode list → provider episode → watch
 * response → all active HLS streams, subtitles and skip windows. Never
 * throws; failures come back as `{ ok: false, error }`.
 */
export async function resolveHiyoriEpisode(input: ResolveAnimeStreamInput): Promise<HiyoriEpisodeResult> {
  const opts: ApiOptions = { timeoutMs: input.timeoutMs, signal: input.signal, baseUrl: input.baseUrl }
  try {
    const data = await getAnimeEpisodes(input.anilistId, opts)
    const malId =
      typeof input.malId === 'number'
        ? input.malId
        : typeof data.mappings?.malId === 'number'
          ? data.mappings.malId
          : undefined
    const source = selectAnimeSource(data, input.audio, input.episode, input.provider)
    if (!source) {
      return {
        ok: false,
        error: `no ${input.audio} episode ${input.episode} for ${input.title} in the anime provider`
      }
    }
    const watch = await getAnimeWatch(source.episode.id, opts)
    const streams = pickHlsStreams(watch.streams)
    if (streams.length === 0) {
      return {
        ok: false,
        error: `no active HLS stream for ${input.title} ${animeEpisodeLabel(input.episode)} (${input.audio})`
      }
    }
    const subtitles = pickSubtitles(watch.subtitles)
    let intro = toSkipRange(watch.intro)
    let outro = toSkipRange(watch.outro)
    // Use the watch response when present; otherwise ask AniSkip for what is
    // missing. A broken AniSkip call never blocks playback.
    if ((!intro || !outro) && malId !== undefined) {
      try {
        const skip = await fetchAniSkip(malId, input.episode, { timeoutMs: 5_000 })
        intro = intro ?? skip.intro
        outro = outro ?? skip.outro
      } catch {
        /* skip times are optional */
      }
    }
    return {
      ok: true,
      data: {
        provider: source.provider,
        watchId: source.episode.id,
        malId,
        episodeTitle: source.episode.title ?? input.episodeTitle,
        episodeDurationSecs:
          typeof source.episode.duration === 'number' && source.episode.duration > 0
            ? source.episode.duration
            : undefined,
        streams,
        subtitles,
        intro,
        outro
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: message.split('\n')[0].trim() || 'anime stream lookup failed' }
  }
}

/**
 * Resolve one episode to a direct HLS row: episode list → provider episode →
 * watch response → best active HLS stream. Never throws: failures come back
 * as an error row with `streamError` so the search and TUI stay alive.
 */
export async function resolveAnimeStream(input: ResolveAnimeStreamInput): Promise<SearchResult> {
  const result = await resolveHiyoriEpisode(input)
  if (!result.ok) return animeErrorRow(input, result.error)
  const data = result.data
  const stream = data.streams[0]
  if (!stream) {
    return animeErrorRow(
      input,
      `no active HLS stream for ${input.title} ${animeEpisodeLabel(input.episode)} (${input.audio})`
    )
  }
  return {
    id: `anime:${input.anilistId}:${input.audio}:${input.episode}:${data.provider}`,
    provider: 'anime',
    title: input.title,
    seeders: 0,
    leechers: 0,
    sizeBytes: 0,
    quality: {},
    anime: true,
    anilistId: input.anilistId,
    malId: data.malId,
    episodeNumber: input.episode,
    audio: input.audio,
    streamUrl: stream.url,
    referer: stream.referer,
    subtitles: data.subtitles,
    intro: data.intro,
    outro: data.outro,
    animeProvider: data.provider,
    animeWatchId: data.watchId,
    episodeTitle: data.episodeTitle,
    episodeDurationSecs: data.episodeDurationSecs
  }
}
