/**
 * AutoEmbed (autoembed.co) — third keyless community source, kept as an
 * optional fallback. BROKEN upstream as of 2026-12-27: the chain is
 *
 *   1. GET https://autoembed.co/movie/imdb/{imdb}
 *      GET https://autoembed.co/tv/imdb/{imdb}-{season}-{episode}
 *      → redirects to autoembed.me; iframe src //player.autoembed.me/embed/...
 *   2. GET player page → `va_src.php?path=…` URL (data-api on the pf iframe,
 *      or inside the player script)
 *   3. GET https://player.autoembed.me/embed/va_src.php?path=…
 *      → used to return { src: "https://stellarconductornexus.com/embed_player_va/…" }
 *        whose landing page is captcha-gated; now it returns an HTML
 *        placeholder page without any player data.
 *
 * The chain is implemented and returns [] whenever the va_src answer is not
 * a direct stream URL (HLS/MP4). It is therefore registered but not in the
 * default config `stream_sources`. When upstream revives it, only
 * parseAutoEmbedVaSrc / the landing step needs revisiting.
 */

import type { StreamCandidate, StreamResolveInput, StreamSource, TitleId } from '../types.js'
import { DEFAULT_STREAM_TIMEOUT_MS } from '../registry.js'
import {
  MAX_HTML_CHARS,
  MAX_JSON_CHARS,
  STREAM_BROWSER_UA,
  candidateLabel,
  fetchLimitedText,
  finalizeCandidates,
  probeStream,
  remainingMs,
  resolveUrl
} from './util.js'
import { parseTwoEmbedIframe } from './twoembed.js'

export const AUTOEMBED_ID = 'autoembed'
export const AUTOEMBED_LABEL = 'AutoEmbed'
export const AUTOEMBED_BASE = 'https://autoembed.co'

/** AutoEmbed path for a TitleId; null when the id cannot be used. */
export function autoEmbedPath(id: TitleId, season?: number, episode?: number): string | null {
  const imdb = typeof id.imdb === 'string' ? id.imdb.trim().toLowerCase() : ''
  if (!/^tt\d{5,}$/.test(imdb)) return null
  if (id.kind === 'movie') return `/movie/imdb/${imdb}`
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
    return `/tv/imdb/${imdb}-${season}-${episode}`
  }
  return null
}

/** Parse the autoembed embed page into its player iframe URL. */
export function parseAutoEmbedIframe(html: string, pageUrl: string): string | null {
  return parseTwoEmbedIframe(html, pageUrl)
}

/**
 * Find the va_src endpoint in a player page: either the `data-api` of the
 * pf iframe or a `va_src.php?path=…` reference in script text.
 */
export function parseAutoEmbedPlayer(html: string, playerUrl: string): string | null {
  try {
    const match = /\/?(?:[\w.-]+\/)*va_src\.php\?[^"'`\s<>]+/i.exec(html)
    if (!match) return null
    return resolveUrl(match[0].replace(/&amp;/g, '&'), playerUrl)
  } catch {
    return null
  }
}

/**
 * Parse the va_src response. Only the legacy JSON shape `{ src: "https://…" }`
 * is understood; the current HTML placeholder returns null.
 */
export function parseAutoEmbedVaSrc(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as { src?: unknown }
    return typeof parsed.src === 'string' && /^https?:\/\//i.test(parsed.src) ? parsed.src : null
  } catch {
    return null
  }
}

/** Build an AutoEmbed source against an alternate base URL (tests use fixtures). */
export function createAutoEmbedSource(baseUrl: string = AUTOEMBED_BASE): StreamSource {
  const base = baseUrl.replace(/\/+$/, '')
  return {
    id: AUTOEMBED_ID,
    label: AUTOEMBED_LABEL,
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
        const path = autoEmbedPath(input.id, input.season, input.episode)
        if (!path) return []
        const pageUrl = `${base}${path}`
        const page = await fetchLimitedText(pageUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: `${base}/`, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_HTML_CHARS
        })
        if (!page) return []
        const playerUrl = parseAutoEmbedIframe(page, pageUrl)
        if (!playerUrl) return []
        const playerHtml = await fetchLimitedText(playerUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: pageUrl, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_HTML_CHARS
        })
        if (!playerHtml) return []
        const vaUrl = parseAutoEmbedPlayer(playerHtml, playerUrl)
        if (!vaUrl) return []
        const vaText = await fetchLimitedText(vaUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: playerUrl, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_JSON_CHARS
        })
        if (!vaText) return []
        const src = parseAutoEmbedVaSrc(vaText)
        if (!src) return []
        // The legacy src is a captcha-gated landing page, not a stream. Only
        // accept it when it is itself HLS/MP4 and passes the probe.
        const kind = /\.m3u8(\?|$)/i.test(src) ? 'hls' : /\.(mp4|mkv|webm)(\?|$)/i.test(src) ? 'file' : null
        if (!kind) return []
        const headers = { referer: playerUrl, userAgent: STREAM_BROWSER_UA }
        const probe = await probeStream(src, kind, headers, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal
        })
        if (!probe) return []
        return finalizeCandidates([
          {
            sourceId: AUTOEMBED_ID,
            label: candidateLabel(AUTOEMBED_ID, { quality: probe.quality }),
            url: src,
            headers,
            ...(probe.quality !== undefined ? { quality: probe.quality } : {})
          }
        ])
      } catch {
        return []
      }
    }
  }
}

export const autoembedSource: StreamSource = createAutoEmbedSource()
