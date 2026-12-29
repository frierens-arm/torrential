/**
 * VidSrc-style keyless community source (vidsrc.buzz).
 *
 * Real chain (recorded 2026-12-27):
 *   1. GET /embed/movie/{imdb} or /embed/tv/{imdb}/{season}/{episode}
 *      → HTML with `var Q = { t: token, ssr: { servers: [{ ref, name, lang }] } }`
 *   2. GET /pl/api.php?a=play&ref=<ref>&t=<t>  (Referer: embed page)
 *      → { url, type } — url may be relative ("/_stream?id=…") or absolute
 *   3. url → HLS master playlist (Referer required, else 403) or direct MP4/MKV
 *   4. GET /pl/api.php?a=subs&type=<movie|tv>&id=<id>&s=<s>&e=<e>&t=<t>
 *      → { subs: [{ label, lang, ref }] }; each sub is /pl/api.php?a=sub&ref=<ref>
 *
 * Every server from Q is tried; only URLs that pass a light probe are
 * returned. Candidates keep Referer + browser UA because /_stream is
 * Referer-gated on the real site (the relay is required to play them).
 * Nothing is cached: stream URLs carry short-lived tokens.
 */

import type { StreamCandidate, StreamHeaders, StreamResolveInput, StreamSource, TitleId } from '../types.js'
import type { StreamSubtitle } from '../../types.js'
import { DEFAULT_STREAM_TIMEOUT_MS } from '../registry.js'
import {
  MAX_HTML_CHARS,
  STREAM_BROWSER_UA,
  candidateLabel,
  fetchLimitedJson,
  fetchLimitedText,
  finalizeCandidates,
  originOf,
  parseQualityLabel,
  probeStream,
  remainingMs,
  resolveUrl
} from './util.js'

export const VIDSRC_ID = 'vidsrc'
export const VIDSRC_LABEL = 'VidSrc'
export const VIDSRC_BASE = 'https://vidsrc.buzz'

/** Cap on servers tried per embed (the movie embed lists 8 today). */
const MAX_SERVERS = 12

export interface VidsrcServer {
  ref: string
  name: string
  lang?: string
}

export interface VidsrcEmbed {
  token: string
  type?: string
  id?: string
  season: number
  episode: number
  servers: VidsrcServer[]
}

export interface VidsrcPlay {
  url: string
  kind: 'hls' | 'file'
}

/**
 * Extract and parse the first JSON object that follows `marker` in HTML
 * ("var Q = {...};"). Balanced-brace scan that respects JSON strings.
 */
export function extractJsonObject(html: string, marker: string): unknown | null {
  try {
    const at = html.indexOf(marker)
    if (at < 0) return null
    const start = html.indexOf('{', at + marker.length)
    if (start < 0) return null
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < html.length; i++) {
      const ch = html[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          return JSON.parse(html.slice(start, i + 1)) as unknown
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/** Parse the embed page (`var Q = {...}`) into token + server list. */
export function parseVidsrcEmbed(html: string): VidsrcEmbed | null {
  const parsed = extractJsonObject(html, 'var Q')
  if (typeof parsed !== 'object' || parsed === null) return null
  const raw = parsed as Record<string, unknown>
  const token = typeof raw.t === 'string' ? raw.t.trim() : ''
  if (token.length === 0) return null
  const ssr =
    typeof raw.ssr === 'object' && raw.ssr !== null ? (raw.ssr as Record<string, unknown>) : {}
  const servers: VidsrcServer[] = []
  if (Array.isArray(ssr.servers)) {
    for (const entry of ssr.servers) {
      if (typeof entry !== 'object' || entry === null) continue
      const item = entry as Record<string, unknown>
      const ref = typeof item.ref === 'string' ? item.ref.trim() : ''
      if (ref.length === 0) continue
      const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : 'Server'
      const lang = typeof item.lang === 'string' && item.lang.trim().length > 0 ? item.lang.trim() : undefined
      servers.push({ ref, name, ...(lang ? { lang } : {}) })
    }
  }
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
  return {
    token,
    ...(typeof raw.type === 'string' ? { type: raw.type } : {}),
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
    season: num(raw.s),
    episode: num(raw.e),
    servers
  }
}

/** Parse the `?a=play` JSON: `{ url, type }` resolved against the play URL. */
export function parseVidsrcPlay(json: unknown, playUrl: string): VidsrcPlay | null {
  if (typeof json !== 'object' || json === null) return null
  const raw = json as Record<string, unknown>
  if (typeof raw.url !== 'string') return null
  const url = resolveUrl(raw.url, playUrl)
  if (!url) return null
  const type = typeof raw.type === 'string' ? raw.type.toLowerCase() : ''
  const path = (() => {
    try {
      return new URL(url).pathname
    } catch {
      return ''
    }
  })()
  let kind: 'hls' | 'file' | null = null
  if (type === 'hls' || /\.m3u8$/i.test(path)) kind = 'hls'
  else if (
    type === 'mp4' ||
    type === 'mkv' ||
    type === 'webm' ||
    /\.(mp4|mkv|webm|mov)$/i.test(path)
  ) {
    kind = 'file'
  }
  if (!kind) return null
  return { url, kind }
}

/** Parse `?a=subs` JSON into subtitle tracks with absolute URLs. */
export function parseVidsrcSubs(json: unknown, apiBase: string): StreamSubtitle[] {
  const subs = (json as { subs?: unknown } | null)?.subs
  if (!Array.isArray(subs)) return []
  const base = apiBase.replace(/\/+$/, '')
  const out: StreamSubtitle[] = []
  const seen = new Set<string>()
  for (const entry of subs) {
    if (typeof entry !== 'object' || entry === null) continue
    const raw = entry as Record<string, unknown>
    const lang = typeof raw.lang === 'string' && raw.lang.trim().length > 0 ? raw.lang.trim() : undefined
    const label =
      typeof raw.label === 'string' && raw.label.trim().length > 0
        ? raw.label.trim()
        : lang ?? 'Subtitle'
    let url: string | null = null
    if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
      url = resolveUrl(raw.url, `${base}/`)
    } else if (typeof raw.ref === 'string' && raw.ref.trim().length > 0) {
      url = resolveUrl(`/pl/api.php?a=sub&ref=${encodeURIComponent(raw.ref.trim())}`, `${base}/`)
    }
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ url, label, ...(lang ? { language: lang } : {}) })
  }
  return out
}

/** Embed path for a TitleId; null when the id cannot be used. */
export function vidsrcEmbedPath(id: TitleId, season?: number, episode?: number): string | null {
  const imdb = typeof id.imdb === 'string' ? id.imdb.trim().toLowerCase() : ''
  if (!/^tt\d{5,}$/.test(imdb)) return null
  if (id.kind === 'movie') return `/embed/movie/${imdb}`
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
    return `/embed/tv/${imdb}/${season}/${episode}`
  }
  return null
}

export interface VidsrcChainOptions {
  sourceId: string
  /** Label prefix shown in candidate labels; defaults to sourceId. */
  displayName?: string
  embedUrl: string
  embed: VidsrcEmbed
  /** Origin that serves /pl/api.php and /_stream (from the embed URL). */
  apiBase: string
  /** Referer sent with the play/subs calls (the embed page URL). */
  playReferer: string
  /** Headers attached to every returned candidate. */
  headers: StreamHeaders
  timeoutMs: number
  startedAt: number
  signal?: AbortSignal
}

async function loadVidsrcSubtitles(opts: VidsrcChainOptions): Promise<StreamSubtitle[]> {
  const { embed, apiBase } = opts
  if (!embed.type || !embed.id) return []
  const query =
    `a=subs&type=${encodeURIComponent(embed.type)}&id=${encodeURIComponent(embed.id)}` +
    `&s=${embed.season}&e=${embed.episode}&t=${encodeURIComponent(embed.token)}`
  const url = `${apiBase}/pl/api.php?${query}`
  const json = await fetchLimitedJson<unknown>(url, {
    timeoutMs: remainingMs(opts.startedAt, opts.timeoutMs),
    signal: opts.signal,
    headers: { referer: `${apiBase}/`, 'user-agent': STREAM_BROWSER_UA }
  })
  return parseVidsrcSubs(json, apiBase)
}

/**
 * Resolve every server from a parsed VidSrc-style embed. Shared by vidsrc
 * itself and 2Embed (which iframes the same player with a numeric id).
 */
export async function resolveVidsrcChain(opts: VidsrcChainOptions): Promise<StreamCandidate[]> {
  const { sourceId, embed, apiBase, headers, timeoutMs, startedAt, signal } = opts
  const displayName = opts.displayName ?? sourceId
  const subtitlesPromise = loadVidsrcSubtitles(opts).catch(() => [] as StreamSubtitle[])
  const jobs = embed.servers.slice(0, MAX_SERVERS).map(async (server, order) => {
    if (signal?.aborted) return null
    const playUrl = `${apiBase}/pl/api.php?a=play&ref=${encodeURIComponent(server.ref)}&t=${encodeURIComponent(embed.token)}`
    const json = await fetchLimitedJson<unknown>(playUrl, {
      timeoutMs: remainingMs(startedAt, timeoutMs),
      signal,
      headers: { referer: opts.playReferer, 'user-agent': STREAM_BROWSER_UA }
    })
    if (signal?.aborted) return null
    const play = parseVidsrcPlay(json, playUrl)
    if (!play) return null
    const probe = await probeStream(play.url, play.kind, headers, {
      timeoutMs: remainingMs(startedAt, timeoutMs),
      signal
    })
    if (!probe) return null
    const language = server.lang ? server.lang.toLowerCase() : 'en'
    const quality = probe.quality ?? parseQualityLabel(server.name) ?? parseQualityLabel(play.url)
    const candidate: StreamCandidate = {
      sourceId,
      label: candidateLabel(displayName, { quality, language, fallback: server.name }),
      url: play.url,
      headers,
      ...(quality !== undefined ? { quality } : {}),
      language,
      subtitles: []
    }
    return { order, candidate }
  })
  const [subtitles, settled] = await Promise.all([subtitlesPromise, Promise.all(jobs)])
  const candidates: StreamCandidate[] = []
  for (const entry of settled) {
    if (!entry) continue
    candidates.push({ ...entry.candidate, subtitles })
  }
  return finalizeCandidates(candidates)
}

function validTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_STREAM_TIMEOUT_MS
}

/** Build a VidSrc source against an alternate base URL (tests use a fixture server). */
export function createVidsrcSource(baseUrl: string = VIDSRC_BASE): StreamSource {
  const base = baseUrl.replace(/\/+$/, '')
  return {
    id: VIDSRC_ID,
    label: VIDSRC_LABEL,
    kind: 'api',
    async resolve(input: StreamResolveInput, opts): Promise<StreamCandidate[]> {
      const startedAt = Date.now()
      const timeoutMs = validTimeout(opts?.timeoutMs)
      const signal = opts?.signal
      try {
        if (signal?.aborted) return []
        const path = vidsrcEmbedPath(input.id, input.season, input.episode)
        if (!path) return []
        const embedUrl = `${base}${path}`
        const html = await fetchLimitedText(embedUrl, {
          timeoutMs: remainingMs(startedAt, timeoutMs),
          signal,
          headers: { referer: `${base}/`, 'user-agent': STREAM_BROWSER_UA },
          maxChars: MAX_HTML_CHARS
        })
        if (!html) return []
        const embed = parseVidsrcEmbed(html)
        if (!embed || embed.servers.length === 0) return []
        const apiBase = originOf(embedUrl) ?? base
        const candidates = await resolveVidsrcChain({
          sourceId: VIDSRC_ID,
          embedUrl,
          embed,
          apiBase,
          playReferer: embedUrl,
          headers: { referer: `${base}/`, userAgent: STREAM_BROWSER_UA },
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

export const vidsrcSource: StreamSource = createVidsrcSource()
