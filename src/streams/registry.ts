/**
 * Stream-lane source registry.
 *
 * Stream sources register themselves once, then resolveStreamLane() runs the
 * sources enabled in config order (`stream_sources`), in parallel, and merges
 * the candidates with duplicates removed. It never throws: a broken, slow or
 * cancelling source just contributes no candidates.
 */

import type { StreamCandidate, StreamResolveInput, StreamSource } from './types.js'

/** Default per-source timeout in ms (config `stream_timeout` is in seconds). */
export const DEFAULT_STREAM_TIMEOUT_MS = 12_000

export interface ResolveStreamLaneOptions {
  /**
   * Source ids to run, in order (config `stream_sources`). Unknown ids are
   * skipped. Omitted = every registered source in registration order.
   */
  sources?: readonly string[]
  /** Per-source timeout in ms (config `stream_timeout` × 1000). */
  timeoutMs?: number
  /** Session cancellation. An aborted lane returns no candidates. */
  signal?: AbortSignal
}

const registry = new Map<string, StreamSource>()

/**
 * Register a stream source. A second registration with the same id replaces
 * the old source in place, so registration order stays stable.
 */
export function registerStreamSource(source: StreamSource): void {
  if (!source || typeof source.id !== 'string' || source.id.trim() === '') {
    throw new TypeError('stream source needs a non-empty id')
  }
  if (typeof source.resolve !== 'function') {
    throw new TypeError(`stream source "${source.id}" needs a resolve() function`)
  }
  registry.set(source.id, source)
}

/** Registered stream sources, in registration order. */
export function listStreamSources(): StreamSource[] {
  return [...registry.values()]
}

function normalizeTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_STREAM_TIMEOUT_MS
}

function pickSources(ids?: readonly string[]): StreamSource[] {
  if (ids === undefined) return listStreamSources()
  const picked: StreamSource[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    const source = registry.get(id)
    if (source) picked.push(source)
  }
  return picked
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim())
}

/**
 * Run one source with a hard timeout and cancellation. The source's own
 * promise is always caught, so a late rejection can never go unhandled.
 */
async function runSource(
  source: StreamSource,
  input: StreamResolveInput,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<StreamCandidate[]> {
  if (parentSignal?.aborted) return []
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onParentAbort: (() => void) | undefined
  try {
    const work = Promise.resolve()
      .then(() => source.resolve(input, { timeoutMs, signal: controller.signal }))
      .then(list => (Array.isArray(list) ? list : []))
      .catch(() => [] as StreamCandidate[])
    const timedOut = new Promise<StreamCandidate[]>(resolve => {
      timer = setTimeout(() => {
        controller.abort()
        resolve([])
      }, timeoutMs)
      timer.unref?.()
    })
    const aborted = new Promise<StreamCandidate[]>(resolve => {
      if (!parentSignal) return
      if (parentSignal.aborted) {
        controller.abort()
        resolve([])
        return
      }
      onParentAbort = () => {
        controller.abort()
        resolve([])
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    })
    return await Promise.race([work, timedOut, aborted])
  } catch {
    return []
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (parentSignal && onParentAbort) parentSignal.removeEventListener('abort', onParentAbort)
  }
}

/**
 * Resolve candidates for one title or episode across the enabled stream
 * sources. Output order follows the source order (`options.sources`, else
 * registration order); candidates are deduped by URL, first one wins. Never
 * throws and never waits longer than `timeoutMs` for a source.
 */
export async function resolveStreamLane(
  input: StreamResolveInput,
  options: ResolveStreamLaneOptions = {}
): Promise<StreamCandidate[]> {
  try {
    if (options.signal?.aborted) return []
    const timeoutMs = normalizeTimeout(options.timeoutMs)
    const sources = pickSources(options.sources)
    if (sources.length === 0) return []
    const lists = await Promise.all(
      sources.map(source => runSource(source, input, timeoutMs, options.signal))
    )
    if (options.signal?.aborted) return []
    const out: StreamCandidate[] = []
    const seen = new Set<string>()
    for (const list of lists) {
      for (const candidate of list) {
        if (!candidate || typeof candidate !== 'object') continue
        if (!isHttpUrl(candidate.url)) continue
        const key = candidate.url.trim()
        if (seen.has(key)) continue
        seen.add(key)
        out.push(candidate.url === key ? candidate : { ...candidate, url: key })
      }
    }
    return out
  } catch {
    return []
  }
}
