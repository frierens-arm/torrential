/**
 * Shared helpers for the keyless community stream sources (VidSrc-style,
 * 2Embed, AutoEmbed). All network reads go through src/utils/http.ts so the
 * project's timeout, UA and challenge handling stay in one place; every body
 * is size-capped before parsing and every helper fails soft.
 */

import { fetchText } from '../../utils/http.js'
import type { StreamCandidate, StreamHeaders } from '../types.js'

/** Desktop browser UA for embed pages (the project UA is not a browser). */
export const STREAM_BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0'

export const MAX_HTML_CHARS = 600_000
export const MAX_JSON_CHARS = 200_000
export const MAX_PLAYLIST_CHARS = 600_000

export interface FetchLimitedOptions {
  timeoutMs: number
  signal?: AbortSignal
  headers?: Record<string, string>
  maxChars?: number
}

/** fetchText + response-size cap. Returns null on failure or oversized body. */
export async function fetchLimitedText(url: string, opts: FetchLimitedOptions): Promise<string | null> {
  try {
    const text = await fetchText(url, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      headers: opts.headers
    })
    const max = opts.maxChars ?? MAX_HTML_CHARS
    if (text.length > max) return null
    return text
  } catch {
    return null
  }
}

/** JSON read with the same size cap; null on any failure. */
export async function fetchLimitedJson<T>(url: string, opts: FetchLimitedOptions): Promise<T | null> {
  const text = await fetchLimitedText(url, {
    ...opts,
    maxChars: opts.maxChars ?? MAX_JSON_CHARS,
    headers: { accept: 'application/json', ...opts.headers }
  })
  if (text === null) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** Resolve a possibly relative URL against a base; null when invalid. */
export function resolveUrl(ref: string, base: string): string | null {
  try {
    const trimmed = ref.trim()
    if (trimmed.length === 0) return null
    const url = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/** Origin of a URL ("https://host") or null. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** Extract a quality tag ("1080p", "720p", …) from free text; undefined if none. */
export function parseQualityLabel(text: string | undefined | null): string | undefined {
  if (!text) return undefined
  const match = /\b(2160|1440|1080|720|480|360|240)\s*p\b/i.exec(text)
  if (match) return `${match[1]}p`
  if (/\b(4k|uhd)\b/i.test(text)) return '2160p'
  return undefined
}

/** Numeric rank for sorting (2160 > 1080 > … > unknown = 0). */
export function qualityRank(quality: string | undefined | null): number {
  if (!quality) return 0
  const match = /(\d{3,4})/.exec(quality)
  return match ? Number.parseInt(match[1], 10) : 0
}

/** Heights advertised in an HLS master playlist (empty for a media playlist). */
export function parseMasterPlaylistHeights(m3u8: string): number[] {
  const heights = new Set<number>()
  for (const match of m3u8.matchAll(/RESOLUTION=\d+x(\d+)/gi)) {
    const height = Number.parseInt(match[1], 10)
    if (Number.isFinite(height) && height > 0) heights.add(height)
  }
  return [...heights].sort((a, b) => b - a)
}

/** Best quality from an HLS master playlist, or the fallback. */
export function bestPlaylistQuality(m3u8: string, fallback?: string): string | undefined {
  const heights = parseMasterPlaylistHeights(m3u8)
  if (heights.length > 0) return `${heights[0]}p`
  return fallback
}

export interface StreamProbe {
  /** "hls" for an .m3u8 playlist, "file" for a direct MP4/MKV/WebM. */
  kind: 'hls' | 'file'
  /** Quality from the HLS master playlist or the URL, when known. */
  quality?: string
}

/**
 * Light check that a resolved URL really plays. HLS: GET the playlist and
 * require #EXTM3U. Direct file: ranged GET, read only the status/headers,
 * cancel the body. Returns null for 4xx/5xx, HTML (Cloudflare) bodies or
 * non-playlist content. Never throws.
 */
export async function probeStream(
  url: string,
  kind: 'hls' | 'file',
  headers: StreamHeaders,
  opts: { timeoutMs: number; signal?: AbortSignal }
): Promise<StreamProbe | null> {
  const requestHeaders: Record<string, string> = {}
  if (headers.referer) requestHeaders.referer = headers.referer
  if (headers.userAgent) requestHeaders['user-agent'] = headers.userAgent
  if (kind === 'hls') {
    const text = await fetchLimitedText(url, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      headers: { ...requestHeaders, range: 'bytes=0-262143' },
      maxChars: MAX_PLAYLIST_CHARS
    })
    if (text === null) return null
    const body = text.replace(/^\uFEFF/, '').trimStart()
    if (!body.startsWith('#EXTM3U')) return null
    const quality = bestPlaylistQuality(body, parseQualityLabel(url))
    return { kind: 'hls', ...(quality !== undefined ? { quality } : {}) }
  }
  if (opts.signal?.aborted) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, opts.timeoutMs))
  timer.unref?.()
  const forward = (): void => controller.abort()
  opts.signal?.addEventListener('abort', forward, { once: true })
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...requestHeaders, range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: controller.signal
    })
    try {
      if (res.status !== 200 && res.status !== 206) return null
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (contentType.includes('text/html') || contentType.includes('application/xhtml')) return null
    } finally {
      // Only the headers matter: never download a video while probing.
      res.body?.cancel().catch(() => {})
    }
    const quality = parseQualityLabel(url)
    return { kind: 'file', ...(quality !== undefined ? { quality } : {}) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', forward)
  }
}

/** Candidate display label: "<sourceId> <quality|fallback> <language>". */
export function candidateLabel(
  sourceId: string,
  parts: { quality?: string; language?: string; fallback?: string }
): string {
  const pieces: string[] = [sourceId]
  const base = parts.quality ?? parts.fallback ?? 'stream'
  pieces.push(base)
  if (parts.language && parts.language !== 'en' && !base.toLowerCase().includes(parts.language.toLowerCase())) {
    pieces.push(parts.language)
  }
  return pieces.join(' ').replace(/\s+/g, ' ').trim()
}

/** Dedupe by URL, then sort best quality first (stable for equal quality). */
export function finalizeCandidates(candidates: readonly StreamCandidate[]): StreamCandidate[] {
  const seen = new Set<string>()
  const unique: StreamCandidate[] = []
  for (const candidate of candidates) {
    if (!candidate.url || seen.has(candidate.url)) continue
    seen.add(candidate.url)
    unique.push(candidate)
  }
  return unique
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      const diff = qualityRank(b.candidate.quality) - qualityRank(a.candidate.quality)
      return diff !== 0 ? diff : a.index - b.index
    })
    .map(entry => entry.candidate)
}

/** Remaining time budget for one hop, never below a small floor. */
export function remainingMs(startedAt: number, totalMs: number, floorMs = 250): number {
  return Math.max(floorMs, totalMs - (Date.now() - startedAt))
}
