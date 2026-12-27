/**
 * Anime stream lane wiring.
 *
 * Anime sources live in src/streams/sources/anime-*.ts (hiyori first, ani-cli
 * as fallback). This module is the single entry point for registering them
 * and for resolving anime episode candidates through the shared registry:
 * titles and episode lists still come from hiyori and AniList; the registry
 * only turns one episode into StreamCandidates.
 */

import type { AudioTrack } from '../types.js'
import type { StreamCandidate, StreamSource, TitleId } from '../streams/types.js'
import { DEFAULT_STREAM_TIMEOUT_MS, registerStreamSource, resolveStreamLane } from '../streams/registry.js'
import { registerAllStreamSources } from '../streams/sources/index.js'
import { hiyoriSource } from '../streams/sources/anime-hiyori.js'
import { anicliSource } from '../streams/sources/anime-anicli.js'

export { hiyoriSource, createHiyoriSource, HIYORI_SOURCE_ID, HIYORI_SOURCE_LABEL } from '../streams/sources/anime-hiyori.js'
export {
  anicliSource,
  createAniCliSource,
  ANICLI_SOURCE_ID,
  ANICLI_SOURCE_LABEL,
  resetAniCliCache
} from '../streams/sources/anime-anicli.js'

/** Anime source ids in default preference order. */
export const ANIME_STREAM_SOURCE_IDS = ['hiyori', 'anicli'] as const

/** Bundled anime stream sources in default preference order. */
export const ANIME_STREAM_SOURCES: readonly StreamSource[] = [hiyoriSource, anicliSource]

/** Register the anime stream sources (idempotent; keeps registration order). */
export function registerAnimeStreamSources(sources: readonly StreamSource[] = ANIME_STREAM_SOURCES): void {
  for (const source of sources) registerStreamSource(source)
}

/** Register movie/TV and anime sources in one call (idempotent). */
export function registerEveryStreamSource(): void {
  registerAllStreamSources()
  registerAnimeStreamSources()
}

export interface AnimeTitleIdentity {
  anilistId: number
  malId?: number
  title: string
  year?: number
}

/** Build the canonical anime TitleId shared by both lanes. */
export function animeTitleId(identity: AnimeTitleIdentity): TitleId {
  const id: TitleId = { kind: 'anime', anilistId: identity.anilistId, title: identity.title }
  if (typeof identity.malId === 'number' && Number.isFinite(identity.malId) && identity.malId > 0) {
    id.malId = Math.trunc(identity.malId)
  }
  if (typeof identity.year === 'number' && Number.isFinite(identity.year) && identity.year > 0) {
    id.year = Math.trunc(identity.year)
  }
  return id
}

export interface AnimeEpisodeCandidatesInput extends AnimeTitleIdentity {
  episode: number
  audio: AudioTrack
  /** Source ids to try, in order; defaults to ANIME_STREAM_SOURCE_IDS. */
  sources?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Resolve one anime episode across the anime stream sources through the
 * registry (hiyori first, ani-cli fallback). Never throws; returns [] when
 * every source has nothing.
 */
export async function resolveAnimeCandidates(
  input: AnimeEpisodeCandidatesInput
): Promise<StreamCandidate[]> {
  try {
    if (!input || typeof input !== 'object') return []
    if (input.signal?.aborted) return []
    registerEveryStreamSource()
    const id = animeTitleId(input)
    const timeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : DEFAULT_STREAM_TIMEOUT_MS
    return await resolveStreamLane(
      { id, episode: input.episode, audio: input.audio === 'dub' ? 'dub' : 'sub' },
      { sources: input.sources ?? ANIME_STREAM_SOURCE_IDS, timeoutMs, signal: input.signal }
    )
  } catch {
    return []
  }
}
