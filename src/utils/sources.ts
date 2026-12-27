import { PROVIDER_IDS } from '../constants.js'

/* ------------------------------------------------------------------ *
 * --sources flag: pick which indexers this session queries
 * ------------------------------------------------------------------ */

/** Accepted spellings → canonical provider ids. */
const SOURCE_ALIASES: Record<string, string> = {
  tpb: 'piratebay',
  piratebay: 'piratebay',
  thepiratebay: 'piratebay',
  apibay: 'piratebay',
  '1337x': '1337x',
  '1337': '1337x',
  x1337: '1337x',
  leet: '1337x',
  nyaa: 'nyaa',
  'nyaa.si': 'nyaa',
  anime: 'anime',
  hiyori: 'anime'
}

export const SOURCE_HINT = 'valid sources: piratebay (tpb), 1337x, nyaa, anime'

export interface SourcesParseResult {
  /** Canonical ids in display order, or null when the input was invalid. */
  providers: string[] | null
  error?: string
}

/**
 * Parse a comma-separated --sources value ("tpb,nyaa") into canonical
 * provider ids. Unknown ids are rejected loudly so typos never silently
 * disable a source the user wanted.
 */
export function parseSourcesFlag(value: string): SourcesParseResult {
  const wanted = value
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  if (wanted.length === 0) {
    return { providers: null, error: `--sources needs at least one source (${SOURCE_HINT})` }
  }
  const ids: string[] = []
  for (const w of wanted) {
    const id = SOURCE_ALIASES[w]
    if (!id) {
      return { providers: null, error: `unknown source "${w}" — ${SOURCE_HINT}` }
    }
    if (!ids.includes(id)) ids.push(id)
  }
  return { providers: PROVIDER_IDS.filter(id => ids.includes(id)) }
}

/* ------------------------------------------------------------------ *
 * --stream-sources flag: pick which stream-lane sources this session uses
 * ------------------------------------------------------------------ */

/**
 * Canonical stream source ids: anime (hiyori, anicli) and movie/TV
 * (vidsrc, twoembed, autoembed). Kept separate from the torrent provider
 * ids above so --sources parsing stays unchanged.
 */
export const STREAM_SOURCE_IDS = ['hiyori', 'anicli', 'vidsrc', 'twoembed', 'autoembed'] as const
export type StreamSourceId = (typeof STREAM_SOURCE_IDS)[number]

/** Accepted spellings → canonical stream source ids. */
const STREAM_SOURCE_ALIASES: Record<string, StreamSourceId> = {
  hiyori: 'hiyori',
  anicli: 'anicli',
  'ani-cli': 'anicli',
  vidsrc: 'vidsrc',
  'vidsrc.buzz': 'vidsrc',
  twoembed: 'twoembed',
  '2embed': 'twoembed',
  '2embed.cc': 'twoembed',
  autoembed: 'autoembed',
  'auto-embed': 'autoembed',
  'autoembed.co': 'autoembed'
}

export const STREAM_SOURCE_HINT =
  'valid stream sources: hiyori, anicli (ani-cli), vidsrc, twoembed (2embed), autoembed'

/** Resolve one stream source spelling/alias to its canonical id, or null. */
export function normalizeStreamSourceId(value: string): StreamSourceId | null {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase()
  return STREAM_SOURCE_ALIASES[key] ?? null
}

export interface StreamSourcesParseResult {
  /** Canonical ids in the order given (order = fallback priority), or null on error. */
  sources: StreamSourceId[] | null
  error?: string
}

/**
 * Parse a comma-separated --stream-sources value ("hiyori,vidsrc"). User
 * order is kept because stream sources are tried in order; duplicates are
 * dropped and unknown ids are rejected loudly.
 */
export function parseStreamSourcesFlag(value: string): StreamSourcesParseResult {
  const wanted = String(value ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  if (wanted.length === 0) {
    return {
      sources: null,
      error: `--stream-sources needs at least one source (${STREAM_SOURCE_HINT})`
    }
  }
  const ids: StreamSourceId[] = []
  for (const raw of wanted) {
    const id = normalizeStreamSourceId(raw)
    if (!id) {
      return { sources: null, error: `unknown stream source "${raw}" — ${STREAM_SOURCE_HINT}` }
    }
    if (!ids.includes(id)) ids.push(id)
  }
  return { sources: ids }
}
