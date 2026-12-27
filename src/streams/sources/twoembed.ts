/**
 * 2Embed (2embed.cc) — second keyless community source, used as a fallback
 * behind VidSrc.
 *
 * Real chain (recorded 2026-12-27):
 *   1. GET https://www.2embed.cc/embed/{imdb}            (movies)
 *      GET https://www.2embed.cc/embedtv/{imdb}&s={s}&e={e}  (series)
 *      → HTML whose iframe points at the VidSrc-style provider with a TMDB
 *        id, e.g. https://vidsrc.buzz/embed/movie/157336?b=2embed
 *   2. The iframe page is the same `var Q` embed resolved by vidsrc.ts
 *      (play → HLS/MP4 → subtitles). 2Embed itself only maps IMDb → that
 *      embed URL and is keyless for us.
 */

import type { StreamCandidate, StreamResolveInput, StreamSource, TitleId } from '../types.js'
import { DEFAULT_STREAM_TIMEOUT_MS } from '../registry.js'
import {
  MAX_HTML_CHARS,
  STREAM_BROWSER_UA,
  fetchLimitedText,
  finalizeCandidates,
  originOf,
  remainingMs,
  resolveUrl
} from './util.js'
import { parseVidsrcEmbed, resolveVidsrcChain } from './vidsrc.js'

export const TWOEMBED_ID = 'twoembed'
export const TWOEMBED_LABEL = '2Embed'
export const TWOEMBED_BASE = 'https://www.2embed.cc'

/** First usable iframe src on a page (protocol-relative allowed). */
export function parseTwoEmbedIframe(html: string, pageUrl: string): string | null {
  try {
    for (const match of html.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      const src = match[1].trim()
      if (src.length === 0 || /^(about:|javascript:|data:)/i.test(src)) continue
      const url = resolveUrl(src, pageUrl)
      if (url) return url
    }
    return null
  } catch {
    return null
  }
}

/** 2Embed embed path for a TitleId; null when the id cannot be used. */
export function twoEmbedPath(id: TitleId, season?: number, episode?: number): string | null {
  const imdb = typeof id.imdb === 'string' ? id.imdb.trim().toLowerCase() : ''
  if (!/^tt\d{5,}$/.test(imdb)) return null
  if (id.kind === 'movie') return `/embed/${imdb}`
  if (id.kind === 'series') {
    if (
      typeof season !== 'number' ||
      typeof episode !== 'number' ||
      !Number.isInteger(season) ||
      !Number.isInteger(episode) ||
      season < 1 ||
      episode < 1
    ) {
      return null
    }
    return `/embedtv/${imdb}&s=${season}&e=${episode}`
  }
  return null
}

/** Build a 2Embed source against an alternate base URL (tests use a fixture server). */
export function createTwoEmbedSource(baseUrl: string = TWOEMBED_BASE): StreamSource {
  const base = baseUrl.replace(/\/+$/, '')
  return {
    id: TWOEMBED_ID,
    label: TWOEMBED_LABEL,
    kind: 'api',
    async resolve(input: StreamResolveInput, opts): Promise<StreamCandidate[]> {
      const startedAt = Date.now()
      const timeoutMs =
        typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : DEFAULT_STREAM_TIMEOUT_MS
      const signal = opts?.signal
      try {
        if (signal?.aborted) return []
        const path = twoEmbedPath(input.id, input.season, input.episode)
        if (!path) return []
        const pageUrl = `${base}${path}`
        const page = await fetchLimitedText(pageUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: `${base}/`, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_HTML_CHARS
        })
        if (!page) return []
        const embedUrl = parseTwoEmbedIframe(page, pageUrl)
        if (!embedUrl) return []
        const embedHtml = await fetchLimitedText(embedUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: `${base}/`, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_HTML_CHARS
        })
        if (!embedHtml) return []
        const embed = parseVidsrcEmbed(embedHtml)
        if (!embed || embed.servers.length === 0) return []
        const apiBase = originOf(embedUrl)
        if (!apiBase) return []
        const candidates = await resolveVidsrcChain({
          sourceId: TWOEMBED_ID,
          displayName: '2embed',
          embedUrl,
          embed,
          apiBase,
          playReferer: embedUrl,
          headers: { referer: `${apiBase}/`, userAgent: STREAM_BROWSER_UA },
          timeoutMs,
          startedAt,
          signal
        })
        return finalizeCandidates(candidates)
      } catch {
        return []
      }
    }
  }
}

export const twoembedSource: StreamSource = createTwoEmbedSource()
