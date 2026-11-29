import type { StreamStats } from '../types.js'
import { formatBytes } from './format.js'

/**
 * Phone hand-off rules that are worth testing without a TUI or a socket:
 * when a share can start, how its clock reads, and what the desktop screen
 * should say about a phone that is (or is not) actually reading.
 */

/** A phone that has not moved a byte for this long is treated as wedged. */
export const PHONE_STALL_SECS = 20

/**
 * Phases in which the engine can expose its file right now.
 *
 * 'picking' is deliberately excluded: no file is attached yet, so a token
 * would serve a 503. Asking for a share before then is remembered and honoured
 * the moment the stream reaches 'ready'.
 */
export function canSharePhone(phase: StreamStats['phase'] | undefined): boolean {
  return phase === 'ready' || phase === 'streaming' || phase === 'done'
}

/** mm:ss, or h:mm:ss past an hour — the phone's read position. */
export function formatClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00'
  const total = Math.floor(totalSeconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

/**
 * Where in the file a byte position lands, in seconds.
 *
 * Bytes are the only thing the HTTP layer knows; the browser needs seconds to
 * seek. With a probed duration this is a linear estimate, which is good enough
 * to drop a mirrored stream near where the desktop player left off (the phone
 * then seeks precisely). Returns null when there is nothing to go on.
 */
export function estimatePositionSecs(
  byte: number | null,
  length: number,
  durationSecs: number | null
): number | null {
  if (byte === null || durationSecs === null) return null
  if (!Number.isFinite(byte) || !Number.isFinite(length) || length <= 0) return null
  if (!Number.isFinite(durationSecs) || durationSecs <= 0) return null
  const ratio = Math.min(1, Math.max(0, byte / length))
  return ratio * durationSecs
}

/** How a live share looks from the desktop: queued, waiting, loaded, reading, wedged. */
export type PhoneTone = 'pending' | 'waiting' | 'page' | 'playing' | 'stalled'

export interface PhoneStatus {
  tone: PhoneTone
  /** One line, no bullet: the screen adds the marker and colour. */
  text: string
}

/**
 * Status line for the share block.
 *
 * The tablet of failure modes this replaces: before, a phone that had loaded
 * the page but never started playing looked identical to one that was happily
 * streaming (`phones > 0` either way), so "buffers forever" had no reading.
 * Returns null when nothing should be shown (no share, none queued).
 */
export function phoneStatus(input: {
  active: boolean
  pending: boolean
  phones: number
  phoneProgress: number | null
  phoneIdleSecs: number | null
  bufferAheadSecs: number | null
  /** Exact clock reported by the page (beats the byte estimate). */
  phonePositionSecs?: number | null
  phoneDurationSecs?: number | null
  /** The phone says it is paused — resuming means "where I left it". */
  phonePaused?: boolean
  /** Bytes/second reaching the phone — the number that explains buffering. */
  phoneBytesPerSec?: number | null
}): PhoneStatus | null {
  if (!input.active) {
    return input.pending
      ? { tone: 'pending', text: 'share queued — starts as soon as the stream is ready' }
      : null
  }
  if (input.phones <= 0) {
    return { tone: 'waiting', text: 'waiting for your phone to load the page…' }
  }

  const idle = input.phoneIdleSecs
  const position = input.phonePositionSecs ?? null
  const duration = input.phoneDurationSecs ?? null
  // "Page loaded" is only true when there is nothing else to go on: a phone
  // that has reported a clock is playing, even before it served bytes.
  if (idle === null && input.phoneProgress === null && position === null) {
    // iOS blocks autoplay until a tap, so this is a real state, not a failure.
    return {
      tone: 'page',
      text: 'phone connected — page loaded, waiting for the video to start on the phone'
    }
  }
  if (input.phonePaused && position !== null) {
    return { tone: 'playing', text: `phone paused at ${formatClock(position)}` }
  }
  if (idle !== null && idle >= PHONE_STALL_SECS) {
    return {
      tone: 'stalled',
      text: `phone connected · no data for ${idle}s — reload the page on the phone, or check the Wi-Fi`
    }
  }

  const parts: string[] = []
  if (position !== null) {
    parts.push(
      duration !== null && duration > 0
        ? `${formatClock(position)} / ${formatClock(duration)}`
        : formatClock(position)
    )
  } else if (input.phoneProgress !== null) {
    parts.push(`${(input.phoneProgress * 100).toFixed(0)}% of the file`)
  }
  if (idle !== null) parts.push(idle < 2 ? 'reading now' : `last read ${idle}s ago`)
  // Only worth printing once it is real: a phone that is stalled shows 0, and
  // "0 B/s" next to a playhead that is not moving is the diagnosis itself.
  const rate = input.phoneBytesPerSec ?? null
  if (rate !== null && rate >= 1000) parts.push(`${formatBytes(rate)}/s`)
  if (input.bufferAheadSecs !== null) {
    parts.push(`cache ≈ ${formatClock(input.bufferAheadSecs)} ahead`)
  }
  return { tone: 'playing', text: `phone connected — ${parts.join(' · ')}` }
}
