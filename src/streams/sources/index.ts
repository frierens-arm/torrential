/**
 * Stream source registration entry point.
 *
 * `ALL_STREAM_SOURCES` lists every source that ships with torrential, in
 * default preference order (anime first, then movie/TV). Call
 * registerAllStreamSources() once before resolveStreamLane().
 */

import { registerStreamSource } from '../registry.js'
import type { StreamSource } from '../types.js'
import { vidsrcSource, createVidsrcSource } from './vidsrc.js'
import { twoembedSource, createTwoEmbedSource } from './twoembed.js'
import { autoembedSource, createAutoEmbedSource } from './autoembed.js'

export { vidsrcSource, createVidsrcSource } from './vidsrc.js'
export { twoembedSource, createTwoEmbedSource } from './twoembed.js'
export { autoembedSource, createAutoEmbedSource } from './autoembed.js'

/** Keyless movie/TV community sources, in fallback order. */
export const MOVIE_STREAM_SOURCES: readonly StreamSource[] = [
  vidsrcSource,
  twoembedSource,
  autoembedSource
]

/** Every bundled stream source in default preference order. */
export const ALL_STREAM_SOURCES: readonly StreamSource[] = [...MOVIE_STREAM_SOURCES]

/** Register every bundled stream source (idempotent; keeps registration order). */
export function registerAllStreamSources(sources: readonly StreamSource[] = ALL_STREAM_SOURCES): void {
  for (const source of sources) registerStreamSource(source)
}
