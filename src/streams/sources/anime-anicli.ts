/**
 * ani-cli anime StreamSource (id: "anicli") — fallback behind hiyori.
 *
 * Titles and episode lists still come from hiyori and AniList; ani-cli is
 * only asked to resolve ONE episode's links:
 *
 *   ANI_CLI_PLAYER=debug ani-cli -e <ep> -S <n> <query>
 *
 * (`--dub` for dub; the installed version's `--help` is probed once and the
 * flags are adapted when it differs.) ani-cli's debug player prints:
 *
 *   All links:
 *   <quality> <server> ><url>|<referer>|<origin>|<hls>|<audio>|<subtitle>
 *   … (older versions: "<quality> ><url>")
 *   Selected link:
 *   <url>
 *   Audio:
 *   <audio url or empty>
 *   Subtitles:
 *   <subtitle url or empty>
 *
 * The process is spawned without a shell, with a timeout and the caller's
 * AbortSignal. Nothing is cached: links are resolved per play request.
 */

import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import type { AudioTrack, StreamSubtitle } from '../../types.js'
import type { StreamCandidate, StreamHeaders, StreamResolveInput, StreamSource } from '../types.js'
import { DEFAULT_STREAM_TIMEOUT_MS } from '../registry.js'
import { findOnPath } from '../../utils/players.js'
import { finalizeCandidates } from './util.js'

export const ANICLI_SOURCE_ID = 'anicli'
export const ANICLI_SOURCE_LABEL = 'ani-cli'
export const ANICLI_BINARY = 'ani-cli'

const ANICLI_HELP_TIMEOUT_MS = 3_000
const ANICLI_MAX_BUFFER = 2 * 1024 * 1024

export interface AniCliLink {
  url: string
  quality?: string
  server?: string
  referer?: string
  /** Audio-track URL from the rich link line (not part of StreamCandidate). */
  audio?: string
  /** Subtitle URL attached to this specific link line. */
  subtitle?: string
}

export interface AniCliDebugResult {
  links: AniCliLink[]
  selected?: string
  subtitles: string[]
  audio?: string
}

export interface AniCliHelp {
  episodeShort: boolean
  episodeLong: boolean
  rangeShort: boolean
  rangeLong: boolean
  selectNthShort: boolean
  selectNthLong: boolean
  dub: boolean
  qualityShort: boolean
  qualityLong: boolean
}

/* ------------------------------------------------------------------ *
 * Pure parsing
 * ------------------------------------------------------------------ */

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g

function cleanLine(line: string): string {
  return line.replace(ANSI_RE, '').trim()
}

function cleanUrl(raw: string): string | null {
  const url = raw.trim().replace(/^[<"']+|[>"']+$/g, '')
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : null
}

function httpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const url = cleanUrl(raw)
  return url ?? undefined
}

/** Normalize an ani-cli quality token ("1080p", "1080", "default"). */
export function normalizeAniCliQuality(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined
  const text = raw.trim().toLowerCase()
  if (text.length === 0 || text === 'default' || text === 'best' || text === 'worst' || text === 'auto' || text === '-') {
    return undefined
  }
  const whole = /^(\d{3,4})p?$/.exec(text)
  if (whole) return `${whole[1]}p`
  const inline = /\b(\d{3,4})\s*p\b/.exec(text)
  return inline ? `${inline[1]}p` : undefined
}

/**
 * Parse one link line from the "All links:" block. Supports the rich
 * v5.2.4 format `<quality> <server> ><url>|<referer>|<origin>|<hls>|<audio>|<sub>`
 * and the older `<quality> ><url>` format.
 */
export function parseAniCliLinkLine(line: string): AniCliLink | null {
  const parts = line.split('|')
  const head = (parts[0] ?? '').trim()
  const arrow = head.indexOf('>')
  if (arrow < 0) return null
  const url = cleanUrl(head.slice(arrow + 1))
  if (!url) return null
  const prefix = head.slice(0, arrow).trim()
  const tokens = prefix.split(/\s+/).filter(Boolean)
  const quality = normalizeAniCliQuality(tokens[0])
  const server = tokens.length > 1 ? tokens.slice(1).join(' ') : undefined
  const referer = httpUrl(parts[1])
  const audio = httpUrl(parts[4])
  const subtitle = httpUrl(parts[5])
  return {
    url,
    ...(quality ? { quality } : {}),
    ...(server ? { server } : {}),
    ...(referer ? { referer } : {}),
    ...(audio ? { audio } : {}),
    ...(subtitle ? { subtitle } : {})
  }
}

/** Parse `ANI_CLI_PLAYER=debug` output into links, selected link and subtitles. */
export function parseAniCliDebug(stdout: string): AniCliDebugResult {
  const links: AniCliLink[] = []
  const seen = new Set<string>()
  const subtitles: string[] = []
  let selected: string | undefined
  let audio: string | undefined
  let section: 'none' | 'links' | 'selected' | 'audio' | 'subtitles' = 'none'
  const lines = (stdout ?? '').split(/\r?\n/)
  const addLink = (link: AniCliLink): void => {
    if (seen.has(link.url)) return
    seen.add(link.url)
    links.push(link)
  }
  for (const rawLine of lines) {
    const line = cleanLine(rawLine)
    if (line.length === 0) continue
    if (/^all links:?$/i.test(line)) {
      section = 'links'
      continue
    }
    if (/^selected link:?$/i.test(line)) {
      section = 'selected'
      continue
    }
    if (/^audio:?$/i.test(line)) {
      section = 'audio'
      continue
    }
    if (/^subtitles?:?$/i.test(line)) {
      section = 'subtitles'
      continue
    }
    if (section === 'links') {
      const link = parseAniCliLinkLine(line)
      if (link) addLink(link)
    } else if (section === 'selected') {
      const url = /(https?:\/\/\S+)/i.exec(line)?.[1]
      const clean = url ? cleanUrl(url) : null
      if (clean && !selected) selected = clean
    } else if (section === 'subtitles') {
      for (const match of line.matchAll(/https?:\/\/\S+/gi)) {
        const url = cleanUrl(match[0])
        if (url && !subtitles.includes(url)) subtitles.push(url)
      }
    } else if (section === 'audio') {
      if (!audio) {
        const url = /(https?:\/\/\S+)/i.exec(line)?.[1]
        const clean = url ? cleanUrl(url) : null
        if (clean) audio = clean
      }
    }
  }
  // Different ani-cli version without section headers: scan for link lines.
  if (links.length === 0) {
    for (const rawLine of lines) {
      const link = parseAniCliLinkLine(cleanLine(rawLine))
      if (link) addLink(link)
    }
  }
  // Last resort: only a selected URL was printed.
  if (links.length === 0 && selected) {
    addLink({ url: selected })
  }
  return {
    links,
    ...(selected ? { selected } : {}),
    subtitles,
    ...(audio ? { audio } : {})
  }
}

/** Read which flags the installed ani-cli advertises in `--help`. */
export function parseAniCliHelp(helpText: string): AniCliHelp {
  const text = helpText ?? ''
  const hasShort = (flag: string): boolean =>
    new RegExp(`(?:^|[\\s,(|/])${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s,)|/]|$)`, 'm').test(text)
  const hasLong = (flag: string): boolean => hasShort(flag)
  return {
    episodeShort: hasShort('-e'),
    episodeLong: hasLong('--episode'),
    rangeShort: hasShort('-r'),
    rangeLong: hasLong('--range'),
    selectNthShort: hasShort('-S'),
    selectNthLong: hasLong('--select-nth'),
    dub: hasLong('--dub'),
    qualityShort: hasShort('-q'),
    qualityLong: hasLong('--quality')
  }
}

/**
 * Build the non-interactive argv for one episode. With no help text the
 * current ani-cli flags are assumed (-e / -S). Returns null when the
 * installed flags cannot express the request (so no menu is ever opened).
 */
export function buildAniCliArgs(
  help: AniCliHelp | null,
  input: { query: string; episode: number; audio: AudioTrack; selectNth?: number }
): string[] | null {
  const query = input.query.replace(/\s+/g, ' ').trim()
  if (query.length === 0) return null
  if (!Number.isInteger(input.episode) || input.episode < 1) return null
  const nth = input.selectNth ?? 1
  if (!Number.isInteger(nth) || nth < 1) return null

  let episodeFlag: string | null = null
  if (!help || help.episodeShort) episodeFlag = '-e'
  else if (help.episodeLong) episodeFlag = '--episode'
  else if (help.rangeShort) episodeFlag = '-r'
  else if (help.rangeLong) episodeFlag = '--range'
  if (!episodeFlag) return null

  let selectFlag: string | null = null
  if (!help || help.selectNthShort) selectFlag = '-S'
  else if (help.selectNthLong) selectFlag = '--select-nth'
  if (!selectFlag) return null

  const dub = input.audio === 'dub'
  if (dub && help && !help.dub) return null

  const args = [episodeFlag, String(input.episode), selectFlag, String(nth)]
  if (dub) args.push('--dub')
  args.push(query)
  return args
}

/* ------------------------------------------------------------------ *
 * Process runner (injectable for tests)
 * ------------------------------------------------------------------ */

export interface AniCliRunOptions {
  timeoutMs: number
  signal?: AbortSignal
  env: NodeJS.ProcessEnv
}

export interface AniCliRunResult {
  stdout: string
  stderr: string
}

export type AniCliRunner = (
  command: string,
  args: string[],
  opts: AniCliRunOptions
) => Promise<AniCliRunResult | null>

/** Environment for a resolve-only call: debug player, no history pollution. */
export function anicliEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ANI_CLI_PLAYER: 'debug',
    // ani-cli checks that the menu program exists even with -S; `cat` is
    // present wherever the POSIX tools ani-cli needs are. The menu is never
    // opened because -S / -e make the run non-interactive.
    ANI_CLI_MENU: process.env.ANI_CLI_MENU && process.env.ANI_CLI_MENU.trim() ? process.env.ANI_CLI_MENU : 'cat',
    ANI_CLI_LOG: '0',
    ANI_CLI_HIST_DIR: path.join(os.tmpdir(), 'torrential-anicli-history'),
    ANI_CLI_TMP_DIR: os.tmpdir(),
    ANI_CLI_DOWNLOAD_DIR: os.tmpdir()
  }
}

/** Default runner: execFile, no shell, hard timeout, caller AbortSignal. */
export function defaultRunAniCli(
  command: string,
  args: string[],
  opts: AniCliRunOptions
): Promise<AniCliRunResult | null> {
  // A .cmd/.bat shim would need a shell; refuse instead of using one.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) return Promise.resolve(null)
  return new Promise(resolve => {
    if (opts.signal?.aborted) {
      resolve(null)
      return
    }
    let done = false
    const finish = (value: AniCliRunResult | null): void => {
      if (done) return
      done = true
      resolve(value)
    }
    try {
      const child = execFile(
        command,
        args,
        {
          cwd: os.tmpdir(),
          env: opts.env,
          timeout: Math.max(1, opts.timeoutMs),
          signal: opts.signal,
          maxBuffer: ANICLI_MAX_BUFFER,
          windowsHide: true,
          encoding: 'utf8'
        },
        (error, stdout, stderr) => {
          if (error) {
            finish(null)
            return
          }
          finish({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        }
      )
      child.on('error', () => finish(null))
    } catch {
      finish(null)
    }
  })
}

const helpCache = new Map<string, AniCliHelp | null>()

/** Drop memoized `--help` probes (tests and PATH changes). */
export function resetAniCliCache(): void {
  helpCache.clear()
}

async function probeAniCliHelp(
  command: string,
  run: AniCliRunner,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv
): Promise<AniCliHelp | null> {
  if (helpCache.has(command)) return helpCache.get(command) ?? null
  const result = await run(command, ['--help'], {
    timeoutMs: Math.min(ANICLI_HELP_TIMEOUT_MS, timeoutMs),
    signal,
    env
  })
  if (signal?.aborted) return null
  const parsed = result && result.stdout.trim().length > 0 ? parseAniCliHelp(result.stdout) : null
  helpCache.set(command, parsed)
  return parsed
}

function defaultFind(): string | null {
  try {
    return findOnPath(ANICLI_BINARY)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * StreamSource
 * ------------------------------------------------------------------ */

export interface AniCliDeps {
  /** Explicit binary path (overrides PATH lookup). */
  bin?: string | null
  /** Custom locator (tests). */
  find?: () => string | null
  /** Custom runner (tests). */
  run?: AniCliRunner
  /** Which search result to pick: 1 = first (default). */
  selectNth?: number
}

export function createAniCliSource(deps: AniCliDeps = {}): StreamSource {
  const find =
    deps.find ??
    ((): string | null => {
      if (deps.bin === null) return null
      if (typeof deps.bin === 'string') return deps.bin
      return defaultFind()
    })
  const run = deps.run ?? defaultRunAniCli

  return {
    id: ANICLI_SOURCE_ID,
    label: ANICLI_SOURCE_LABEL,
    kind: 'api',
    async resolve(input: StreamResolveInput, opts): Promise<StreamCandidate[]> {
      const startedAt = Date.now()
      const totalTimeout =
        typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : DEFAULT_STREAM_TIMEOUT_MS
      const signal = opts?.signal
      try {
        if (signal?.aborted) return []
        const episode = input.episode
        if (typeof episode !== 'number' || !Number.isInteger(episode) || episode < 1) return []
        const audio: AudioTrack = input.audio === 'dub' ? 'dub' : 'sub'
        const query = input.id?.title ?? ''
        if (query.trim().length === 0) return []
        const command = find()
        if (!command) return []
        const env = anicliEnv()
        const remaining = (): number => Math.max(250, totalTimeout - (Date.now() - startedAt))

        const help = await probeAniCliHelp(command, run, remaining(), signal, env)
        if (signal?.aborted) return []
        const args = buildAniCliArgs(help, {
          query,
          episode,
          audio,
          ...(deps.selectNth !== undefined ? { selectNth: deps.selectNth } : {})
        })
        if (!args) return []
        const result = await run(command, args, { timeoutMs: remaining(), signal, env })
        if (!result || signal?.aborted) return []

        const parsed = parseAniCliDebug(result.stdout)
        const subtitleFallback: StreamSubtitle[] = parsed.subtitles.map(url => ({
          url,
          label: 'Subtitles'
        }))
        const candidates: StreamCandidate[] = []
        for (const link of parsed.links) {
          const headers: StreamHeaders | undefined = link.referer ? { referer: link.referer } : undefined
          const labelParts = [ANICLI_SOURCE_ID]
          if (link.quality) labelParts.push(link.quality)
          else if (link.server) labelParts.push(link.server)
          labelParts.push(audio)
          const subtitles: StreamSubtitle[] = link.subtitle
            ? [{ url: link.subtitle, label: 'Subtitles' }]
            : subtitleFallback
          candidates.push({
            sourceId: ANICLI_SOURCE_ID,
            label: labelParts.join(' '),
            url: link.url,
            ...(headers ? { headers } : {}),
            ...(link.quality !== undefined ? { quality: link.quality } : {}),
            language: audio,
            ...(subtitles.length > 0 ? { subtitles } : {})
          })
        }
        return finalizeCandidates(candidates)
      } catch {
        return []
      }
    }
  }
}

export const anicliSource: StreamSource = createAniCliSource()
