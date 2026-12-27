import type { SearchResult } from '../types.js'
import { buildSeriesIndex, bySeeders, seriesSummaries, type SeriesSummary } from '../utils/tv.js'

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
