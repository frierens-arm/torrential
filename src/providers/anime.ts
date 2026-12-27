import type { Provider, SearchResult } from '../types.js'
import { HIYORI_API_BASE } from '../utils/hiyori.js'
import { searchAnime, animeShowRow } from '../utils/hiyori.js'

/**
 * Anime — a direct-stream provider, not a torrent indexer.
 *
 * Search returns one row per matching show (AniList id, title, format, year,
 * episode count). The anime screen fetches /episodes/<anilistId> for the
 * episode list and /watch/... when an episode is picked (see utils/hiyori.ts).
 * A failed call surfaces as a provider error chip and never blocks the
 * torrent sources, which run independently in the aggregator.
 */
export const animeProvider: Provider = {
  info: { id: 'anime', label: 'anime', host: new URL(HIYORI_API_BASE).host, kind: 'api' },

  async search(query, opts): Promise<SearchResult[]> {
    const response = await searchAnime(query, {
      perPage: 8,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    })
    const shows = Array.isArray(response.results) ? response.results : []
    return shows
      .filter(show => show && typeof show.id === 'number')
      .slice(0, 12)
      .map(animeShowRow)
  }
}
