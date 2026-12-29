import type { SearchResult, StreamCandidate } from '../types.js'
import type { StreamResolveInput } from '../streams/types.js'
import type { SourceHealthStatus } from '../utils/health.js'
import { normalizeTitle } from '../utils/metadata.js'
import { buildSeriesIndex, bySeeders, seriesSummaries, type SeriesSummary } from '../utils/tv.js'
import type { SourceCardContext } from './navigation.js'

/** One row of the unified results list: anime show, torrent series, or movie. */
export type ResultRow =
  | { kind: 'anime'; key: string; result: SearchResult }
  | { kind: 'series'; key: string; summary: SeriesSummary }
  | { kind: 'movie'; key: string; result: SearchResult }

/**
 * Build the single results list. Anime shows, torrent series and movies live
 * in one list with clear type tags; the user never picks a "mode" to find
 * anime. Anime rows come first (direct streams), then series, then movies.
 */
export function buildResultRows(allResults: SearchResult[]): ResultRow[] {
  const rows: ResultRow[] = []
  const seenAnime = new Set<string>()
  for (const r of allResults) {
    if (r.anime !== true || r.streamError) continue
    if (seenAnime.has(r.id)) continue
    seenAnime.add(r.id)
    rows.push({ kind: 'anime', key: r.id, result: r })
  }
  const index = buildSeriesIndex(allResults)
  for (const summary of seriesSummaries(index)) {
    rows.push({ kind: 'series', key: `series:${summary.key}`, summary })
  }
  const movies = allResults
    .filter(r => !r.anime && r.media?.kind === 'movie')
    .sort(bySeeders)
  for (const movie of movies) {
    rows.push({ kind: 'movie', key: movie.id, result: movie })
  }
  return rows
}

/* ------------------------------------------------------------------ *
 * Source card: TORRENTS + STREAMS for one title or episode
 * ------------------------------------------------------------------ */

/**
 * Anime sources (hiyori, ani-cli) only serve anime inputs; movie/TV sources
 * (vidsrc, 2embed, autoembed) only serve movie/series inputs. Anything else
 * is treated as a movie/TV source.
 */
export function sourceAppliesToInput(sourceId: string, input: StreamResolveInput | null): boolean {
  if (!input || !input.id) return false
  const animeSource = sourceId === 'hiyori' || sourceId === 'anicli'
  const kind = input.id.kind
  return animeSource ? kind === 'anime' : kind === 'movie' || kind === 'series'
}

/** One candidate inside a source group, with its flat index in the stream list. */
export interface StreamCardCandidate {
  candidate: StreamCandidate
  /** 0-based index in the flat stream list (display order). */
  index: number
}

/** Candidates grouped by source, with the source health dot. */
export interface StreamCardGroup {
  sourceId: string
  label: string
  status: SourceHealthStatus
  down: boolean
  /** True when this source can serve the card's input kind (anime vs movie/TV). */
  applicable: boolean
  candidates: StreamCardCandidate[]
}

export interface GroupStreamOptions {
  /** Enabled source ids in config order (a source with no candidates still shows). */
  sources: readonly string[]
  /** Health status lookup (usually sourceHealth.status). */
  statusOf: (sourceId: string) => SourceHealthStatus
  /** The input that was resolved (null for a pack). */
  input: StreamResolveInput | null
  /** Move down sources to the end (default true). */
  sortDownLast?: boolean
}

/**
 * Group resolved candidates by source. Every enabled source appears once (in
 * config order) so a broken or empty one stays visible, unknown source ids
 * from a candidate are appended in candidate order, and down sources sort
 * last (stable otherwise). Flat stream indices are re-assigned in display
 * order.
 */
export function groupStreamCandidates(
  candidates: readonly StreamCandidate[],
  opts: GroupStreamOptions
): StreamCardGroup[] {
  const order: string[] = []
  const bySource = new Map<string, StreamCandidate[]>()
  const add = (id: string): void => {
    if (id.length === 0 || order.includes(id)) return
    order.push(id)
    bySource.set(id, [])
  }
  for (const id of opts.sources) add(typeof id === 'string' ? id.trim() : '')
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.sourceId !== 'string') continue
    const id = candidate.sourceId.trim()
    if (id.length === 0) continue
    add(id)
    bySource.get(id)!.push(candidate)
  }
  const groups: StreamCardGroup[] = order.map(sourceId => {
    const status = opts.statusOf(sourceId)
    return {
      sourceId,
      label: sourceId,
      status,
      down: status === 'down',
      applicable: sourceAppliesToInput(sourceId, opts.input),
      candidates: (bySource.get(sourceId) ?? []).map(candidate => ({ candidate, index: -1 }))
    }
  })
  const ordered =
    opts.sortDownLast === false
      ? groups
      : [...groups.filter(g => !g.down), ...groups.filter(g => g.down)]
  let index = 0
  for (const group of ordered) {
    for (const entry of group.candidates) entry.index = index++
  }
  return ordered
}

/**
 * Which enabled sources to ask for one card. Non-applicable sources are
 * never asked (a movie is not a hiyori failure), down sources are skipped
 * until their cooldown passes, and with stream_fallback off only the first
 * applicable source is asked.
 */
export function enabledStreamSourceIds(opts: {
  sources: readonly string[]
  input: StreamResolveInput | null
  allowFallback: boolean
  isDown: (sourceId: string) => boolean
}): string[] {
  if (!opts.input) return []
  const ids: string[] = []
  for (const raw of opts.sources) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id.length === 0 || ids.includes(id)) continue
    if (!sourceAppliesToInput(id, opts.input)) continue
    if (opts.isDown(id)) continue
    ids.push(id)
  }
  return opts.allowFallback ? ids : ids.slice(0, 1)
}

/** Enabled sources that apply to this input (for display, down ones included). */
export function applicableStreamSourceIds(
  sources: readonly string[],
  input: StreamResolveInput | null
): string[] {
  if (!input) return []
  const ids: string[] = []
  for (const raw of sources) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id.length === 0 || ids.includes(id)) continue
    if (sourceAppliesToInput(id, input)) ids.push(id)
  }
  return ids
}

/** One row of the card's flat cursor model, in display order. */
export type CardRow =
  | { kind: 'torrent'; result: SearchResult; key: string }
  | { kind: 'stream'; candidate: StreamCandidate; groupIndex: number; streamIndex: number; key: string }

/**
 * Flat display list for the card: torrents ranked by seeders first, then the
 * stream candidates grouped by source.
 */
export function buildCardRows(
  torrents: readonly SearchResult[],
  groups: readonly StreamCardGroup[]
): CardRow[] {
  const rows: CardRow[] = []
  const sorted = [...torrents].sort(bySeeders)
  for (const result of sorted) {
    rows.push({ kind: 'torrent', result, key: `torrent:${result.id}` })
  }
  let streamIndex = 0
  groups.forEach((group, groupIndex) => {
    for (const entry of group.candidates) {
      rows.push({
        kind: 'stream',
        candidate: entry.candidate,
        groupIndex,
        streamIndex: streamIndex++,
        key: `stream:${streamIndex}:${entry.candidate.sourceId}:${entry.candidate.label}`
      })
    }
  })
  return rows
}

/** Torrent rows ranked by seeders (the card's TORRENTS section). */
export function rankCardTorrents(torrents: readonly SearchResult[]): SearchResult[] {
  return [...torrents].sort(bySeeders)
}

/** Resolve input for a source card; null for packs and unknown identities. */
export function streamInputForCard(
  ctx: SourceCardContext,
  id: import('../types.js').TitleId | null
): StreamResolveInput | null {
  if (ctx.kind === 'anime') {
    return {
      id: {
        kind: 'anime',
        anilistId: ctx.anilistId,
        ...(ctx.malId !== undefined ? { malId: ctx.malId } : {}),
        title: ctx.title,
        ...(ctx.year !== undefined ? { year: ctx.year } : {})
      },
      episode: ctx.episode,
      audio: ctx.audio
    }
  }
  if (ctx.kind === 'pack') return null
  if (!id) return null
  if (ctx.kind === 'movie') return { id }
  const season = ctx.ref.kind === 'season' ? ctx.ref.season : ctx.ref.kind === 'unsorted' ? 1 : undefined
  return { id, ...(season !== undefined ? { season } : {}), episode: ctx.episode }
}

/** Best-effort torrent rows for an anime episode from the same search results. */
export function torrentsForAnimeEpisode(
  results: readonly SearchResult[],
  input: { title: string; episode: number }
): SearchResult[] {
  const want = normalizeTitle(input.title)
  if (want.length === 0) return []
  const out: SearchResult[] = []
  const seen = new Set<string>()
  for (const r of results) {
    if (!r || r.anime === true) continue
    if (r.scope === undefined || r.scope.kind !== 'episode') continue
    if (r.scope.episode !== input.episode) continue
    const show = normalizeTitle(r.show ?? '')
    if (show.length === 0) continue
    if (!(show === want || want.includes(show) || show.includes(want))) continue
    if (seen.has(r.id)) continue
    seen.add(r.id)
    out.push(r)
  }
  return out.sort(bySeeders)
}

/**
 * Canonical SearchResult describing one stream candidate for the player
 * session, the stream screen and the teardown/resume rules. It carries the
 * ephemeral candidate URL in memory only — nothing here is persisted.
 */
export function streamCandidateRow(ctx: SourceCardContext, candidate: StreamCandidate): SearchResult {
  const base = {
    id: `stream:${candidate.sourceId}:${ctx.kind === 'anime' ? ctx.anilistId : ctx.title}:${
      ctx.kind === 'anime' || ctx.kind === 'episode' ? ctx.episode : 'movie'
    }:${candidate.quality ?? candidate.label}`,
    provider: candidate.sourceId,
    title: ctx.title,
    seeders: 0,
    leechers: 0,
    sizeBytes: 0,
    quality: candidate.quality ? { resolution: candidate.quality } : {},
    streamUrl: candidate.url,
    ...(candidate.headers?.referer ? { referer: candidate.headers.referer } : {}),
    subtitles: [...(candidate.subtitles ?? [])],
    intro: candidate.intro ?? null,
    outro: candidate.outro ?? null
  }
  if (ctx.kind === 'anime') {
    return {
      ...base,
      anime: true,
      anilistId: ctx.anilistId,
      malId: ctx.malId,
      episodeNumber: ctx.episode,
      audio: ctx.audio,
      animeProvider: ctx.animeProvider ?? candidate.sourceId,
      episodeTitle: ctx.episodeTitle,
      episodeDurationSecs: ctx.episodeDurationSecs
    }
  }
  if (ctx.kind === 'episode') {
    const season = ctx.ref.kind === 'season' ? ctx.ref.season : null
    return {
      ...base,
      show: ctx.title,
      episodeNumber: ctx.episode,
      audio: 'sub',
      media: { kind: 'episode', confidence: 1 },
      scope: { kind: 'episode', season, episode: ctx.episode },
      scopeLabel: season === null ? `E${ctx.episode}` : `S${String(season).padStart(2, '0')}E${String(ctx.episode).padStart(2, '0')}`
    }
  }
  if (ctx.kind === 'movie') {
    return { ...base, media: { kind: 'movie', confidence: 1 } }
  }
  return { ...base, media: { kind: 'season-pack', confidence: 1 } }
}
