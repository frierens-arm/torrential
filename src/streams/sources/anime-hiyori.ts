/**
 * Hiyori anime StreamSource (id: "hiyori").
 *
 * Wraps the existing hiyori flow (utils/hiyori.ts) behind the StreamSource
 * contract: episode list → provider episode → watch response → EVERY active
 * HLS stream as a candidate (not only the first), each with referer,
 * subtitles, intro/outro and quality from the stream metadata.
 */

import type { AudioTrack } from '../../types.js'
import type { StreamCandidate, StreamHeaders, StreamResolveInput, StreamSource } from '../types.js'
import { DEFAULT_STREAM_TIMEOUT_MS } from '../registry.js'
import { HIYORI_API_BASE, hiyoriStreamQuality, resolveHiyoriEpisode } from '../../utils/hiyori.js'

export const HIYORI_SOURCE_ID = 'hiyori'
export const HIYORI_SOURCE_LABEL = 'hiyori'

function validReferer(value: unknown): string | undefined {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? value.trim() : undefined
}

/** Build a hiyori source against an alternate API base (tests use fixtures). */
export function createHiyoriSource(baseUrl: string = HIYORI_API_BASE): StreamSource {
  return {
    id: HIYORI_SOURCE_ID,
    label: HIYORI_SOURCE_LABEL,
    kind: 'api',
    async resolve(input: StreamResolveInput, opts): Promise<StreamCandidate[]> {
      try {
        const anilistId = input.id?.anilistId
        const episode = input.episode
        if (typeof anilistId !== 'number' || !Number.isFinite(anilistId) || anilistId <= 0) return []
        if (typeof episode !== 'number' || !Number.isFinite(episode) || episode <= 0) return []
        if (opts?.signal?.aborted) return []
        const audio: AudioTrack = input.audio === 'dub' ? 'dub' : 'sub'
        const timeoutMs =
          typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
            ? opts.timeoutMs
            : DEFAULT_STREAM_TIMEOUT_MS
        const result = await resolveHiyoriEpisode({
          anilistId,
          malId: input.id.malId,
          title: input.id.title,
          episode,
          audio,
          timeoutMs,
          signal: opts?.signal,
          baseUrl
        })
        if (!result.ok) return []
        const data = result.data
        const seen = new Set<string>()
        const candidates: StreamCandidate[] = []
        for (const stream of data.streams) {
          if (seen.has(stream.url)) continue
          seen.add(stream.url)
          const referer = validReferer(stream.referer)
          const headers: StreamHeaders | undefined = referer ? { referer } : undefined
          const quality = hiyoriStreamQuality(stream)
          const labelParts = [HIYORI_SOURCE_LABEL]
          if (quality) labelParts.push(quality)
          labelParts.push(audio)
          candidates.push({
            sourceId: HIYORI_SOURCE_ID,
            label: labelParts.join(' '),
            url: stream.url,
            ...(headers ? { headers } : {}),
            ...(quality !== undefined ? { quality } : {}),
            language: audio,
            subtitles: data.subtitles,
            intro: data.intro,
            outro: data.outro
          })
        }
        return candidates
      } catch {
        return []
      }
    }
  }
}

export const hiyoriSource: StreamSource = createHiyoriSource()
