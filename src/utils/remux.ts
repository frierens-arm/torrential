import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { findOnPath } from './players.js'

/**
 * Live remux for the phone hand-off.
 *
 * A mobile browser cannot demux Matroska, AVI or MPEG-TS, which is what most
 * torrents actually contain — so the phone page used to end at "open this in
 * VLC". When ffmpeg is installed it can do much better than that: the video
 * stream is COPIED (never re-encoded, so it costs almost no CPU) into
 * fragmented MP4, and the audio is normalised to AAC stereo, which every phone
 * decodes. Nothing touches the disk — ffmpeg reads the same local stream URL
 * the desktop player would have opened, and the turbo window follows it.
 *
 * Honest limits, and the page states them:
 *  - no seeking: a live pipe has no byte ranges, so the phone plays from the
 *    start. Watch from the beginning, or hand the file to VLC.
 *  - video codecs a browser does not decode (HEVC, MPEG-4 Part 2 / XviD) are
 *    copied as-is and will still fail at the phone — VLC remains the answer,
 *    or a full transcode that this tool deliberately does not do.
 */

/** Locations a GUI install lands in without being on PATH. */
const STANDARD_FFMPEG = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']

let cachedFfmpeg: string | null | undefined

/** ffprobe ships with ffmpeg; only the duration probe needs it. */
const STANDARD_FFPROBE = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']

let cachedFfprobe: string | null | undefined

export function findFfprobe(): string | null {
  if (cachedFfprobe !== undefined) return cachedFfprobe
  const onPath = findOnPath('ffprobe')
  if (onPath) {
    cachedFfprobe = onPath
    return onPath
  }
  for (const candidate of STANDARD_FFPROBE) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      cachedFfprobe = candidate
      return candidate
    } catch {
      /* not installed here */
    }
  }
  cachedFfprobe = null
  return null
}

/** Memoized ffmpeg lookup — the stream screen asks on every render. */
export function findFfmpeg(): string | null {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg
  const onPath = findOnPath('ffmpeg')
  if (onPath) {
    cachedFfmpeg = onPath
    return onPath
  }
  for (const candidate of STANDARD_FFMPEG) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      cachedFfmpeg = candidate
      return candidate
    } catch {
      /* not installed here */
    }
  }
  cachedFfmpeg = null
  return null
}

/** Forget the memoized lookup (tests, and `--doctor` style re-probes). */
export function resetFfmpegCache(): void {
  cachedFfmpeg = undefined
  cachedFfprobe = undefined
}

/**
 * ffmpeg argv for one live remux session.
 *
 * `-c:v copy` is the whole point: the bytes already on disk are reused. Audio
 * is re-encoded because AC3/DTS/TrueHD are exactly what breaks mobile playback,
 * and stereo AAC costs a percent of one core.
 */
export function remuxArgs(sourceUrl: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    sourceUrl,
    // First video stream, first audio stream if the file has one.
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-b:a',
    '192k',
    // Subtitles and data tracks cannot ride in this pipe; VLC still has them.
    '-sn',
    '-dn',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1'
  ]
}

/**
 * Duration of the streamed file, in seconds, or null.
 *
 * Needed only to turn a byte position into a timestamp: the HTTP layer knows
 * bytes, the browser seeks in seconds, and this closes that gap for a mirror
 * hand-off. ffprobe reads headers (and, for Matroska, the tail Cues the engine
 * already prefetches), so it returns in a beat — and never blocks a share.
 */
export function probeDurationSecs(sourceUrl: string, timeoutMs = 4000): Promise<number | null> {
  const command = findFfprobe()
  if (!command) return Promise.resolve(null)
  return new Promise(resolve => {
    let out = ''
    let settled = false
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        command,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', sourceUrl],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      )
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      finish(null)
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.once('error', () => finish(null))
    child.once('exit', () => {
      const value = Number.parseFloat(out.trim())
      finish(Number.isFinite(value) && value > 0 ? value : null)
    })
  })
}

/** One prepared remux session: what to spawn and with which arguments. */
export interface RemuxPlan {
  command: string
  args: string[]
}

/** Build the plan for a source URL, or null when ffmpeg is unavailable. */
export function remuxPlanFor(sourceUrl: string | null): RemuxPlan | null {
  const command = findFfmpeg()
  if (!command || !sourceUrl) return null
  return { command, args: remuxArgs(sourceUrl) }
}
