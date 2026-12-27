import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { log, logError } from './log.js'
import { buildSkipScriptOpts, type DirectPlaybackSpec } from './direct.js'
import { mpvIpcOption } from './mpv-ipc.js'

/** A player we found installed on this machine. */
export interface InstalledPlayer {
  name: string // 'mpv' | 'vlc' | 'iina' | custom label
  command: string // resolved executable to spawn
  how: 'PATH' | 'standard-location' | 'custom'
}

/** A fully-resolved launch attempt (URL + flags baked into argv). */
export interface PlayerLaunch {
  name: string // display name, e.g. 'mpv', 'VLC', 'system default'
  kind: 'player' | 'opener'
  command: string
  args: string[]
  /** Openers (xdg-open/open/start) exit immediately — no exit event drives teardown. */
  detached: boolean
  /** Second the player was asked to start at (mirror switchback), if any. */
  startSecs?: number | null
  /** mpv/IINA IPC socket the argv asked for (playback clock), when applied. */
  ipcSocketPath?: string | null
}

const WINDOWS_EXTS = ['.exe', '.com']

function isWindows(): boolean {
  return process.platform === 'win32'
}

function isMac(): boolean {
  return process.platform === 'darwin'
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** Locate `name` on PATH (respecting PATHEXT on Windows; only directly spawnable extensions). */
export function findOnPath(name: string): string | null {
  if (name.includes('/') || name.includes('\\')) {
    return isExecutable(name) ? name : null
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const candidates = isWindows()
    ? WINDOWS_EXTS.map(ext => name + ext)
    : [name]
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate)
      if (isExecutable(full)) return full
    }
  }
  return null
}

/** Well-known install locations that PATH lookups can miss. */
const STANDARD_LOCATIONS: Array<{ name: string; platform: NodeJS.Platform; paths: string[] }> = [
  { name: 'vlc', platform: 'darwin', paths: ['/Applications/VLC.app/Contents/MacOS/VLC'] },
  {
    name: 'iina',
    platform: 'darwin',
    paths: ['/Applications/IINA.app/Contents/MacOS/iina-cli']
  },
  {
    name: 'vlc',
    platform: 'win32',
    paths: [
      'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
      'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe'
    ]
  },
  {
    name: 'mpv',
    platform: 'win32',
    paths: ['C:\\Program Files\\mpv\\mpv.exe', 'C:\\Program Files (x86)\\mpv\\mpv.exe']
  }
]

/** Detect every stream-capable player we can find, in quality order. */
export function detectInstalledPlayers(): InstalledPlayer[] {
  const found: InstalledPlayer[] = []
  const seen = new Set<string>()
  // Dedupe by name as well as path: `/usr/local/bin/iina` is a symlink to the
  // bundle's iina-cli, and listing "iina" twice in --doctor is just noise.
  const push = (p: InstalledPlayer) => {
    if (seen.has(p.command) || found.some(existing => existing.name === p.name)) return
    seen.add(p.command)
    found.push(p)
  }

  for (const name of ['mpv', 'vlc', 'iina-cli', 'iina']) {
    const cmd = findOnPath(name)
    if (cmd) {
      push({
        name: name === 'iina-cli' ? 'iina' : name,
        command: cmd,
        how: 'PATH'
      })
    }
  }
  for (const loc of STANDARD_LOCATIONS) {
    if (loc.platform !== process.platform) continue
    for (const p of loc.paths) {
      if (isExecutable(p)) push({ name: loc.name, command: p, how: 'standard-location' })
    }
  }
  return found
}

let detectionCache: InstalledPlayer[] | null = null

/**
 * Memoized player detection. Filesystem scans used to run on every stream
 * start; they now run once per session so the ready path never pays for
 * them. `--list-players` still calls the uncached variant for truth.
 */
export function cachedInstalledPlayers(): InstalledPlayer[] {
  if (detectionCache === null) detectionCache = detectInstalledPlayers()
  return detectionCache
}

/** The OS URL opener used for default_player: "system". */
export function systemOpener(): PlayerLaunch | null {
  if (isMac()) {
    return { name: 'system default (open)', kind: 'opener', command: 'open', args: [], detached: true }
  }
  if (isWindows()) {
    return {
      name: 'system default (start)',
      kind: 'opener',
      command: 'cmd',
      args: [],
      detached: true
    }
  }
  const xdg = findOnPath('xdg-open')
  if (xdg) {
    return { name: 'system default (xdg-open)', kind: 'opener', command: xdg, args: [], detached: true }
  }
  return null
}

/**
 * Per-player buffering defaults for slow links. Players are happy to buffer
 * minutes of readahead — they just need to be told. Applied ONLY when the
 * user has not configured their own player_flags (those always win), and
 * only for players these flags are verified to accept.
 */
const MPV_SMOOTH_DEFAULTS = [
  '--cache=yes',
  '--cache-secs=90',
  '--demuxer-readahead-secs=90',
  '--demuxer-max-bytes=1GiB',
  '--force-window=immediate',
  '--network-timeout=60'
]
const VLC_SMOOTH_DEFAULTS = ['--network-caching=10000']

/** Build the argv for a known player about to receive our stream URL. */
export function buildPlayerLaunch(
  player: InstalledPlayer,
  url: string,
  flags: string[],
  startSecs: number | null = null,
  ipcSocketPath: string | null = null
): PlayerLaunch {
  const args: string[] = []
  let name = player.name
  const ipcArg = ipcSocketPath ? mpvIpcOption(player, ipcSocketPath) : null
  // Resume offsets are per-player: mpv takes --start=, VLC --start-time= and
  // IINA forwards --mpv-* to mpv. A custom binary and the OS opener get none —
  // guessing an unknown flag could abort the launch entirely.
  const start = startSecs !== null && startSecs > 0 ? Math.floor(startSecs) : null
  if (player.how === 'custom') {
    name = path.basename(player.command)
    args.push(url, ...flags)
  } else if (player.name === 'iina') {
    // iina-cli takes the URL as a POSITIONAL argument. Unknown --flags are
    // forwarded to mpv as raw options and abort loading, so only pass real
    // iina-cli flags:
    //   --no-stdin      we never pipe media through stdin
    //   --keep-running  keeps the CLI process alive until the IINA app quits,
    //                   which is the exit event that drives our teardown
    // (Verified against iina-cli main.swift + webtorrent-cli's player table.)
    // `--mpv-start` is the resume offset: iina-cli forwards any real mpv option
    // through `--mpv-`, and a live run of IINA 1.x with `--mpv-start=3` logs
    // `[lavf] queuing seek to 3.000000`. Buffering tuning for IINA is
    // intentionally left to player_flags.
    if (start !== null) args.push(`--mpv-start=${start}`)
    if (ipcArg) args.push(ipcArg)
    args.push('--no-stdin', '--keep-running', url, ...flags)
    name = 'IINA'
  } else if (player.name === 'vlc') {
    // Exit when playback ends so teardown fires immediately.
    const base = flags.length > 0 ? flags : VLC_SMOOTH_DEFAULTS
    const all = base.includes('--play-and-exit') ? base : [...base, '--play-and-exit']
    if (start !== null) args.push(`--start-time=${start}`)
    args.push(url, ...all)
    name = 'VLC'
  } else {
    // mpv — plays the HTTP stream directly, honors --cache style flags.
    if (start !== null) args.push(`--start=${start}`)
    if (ipcArg) args.push(ipcArg)
    args.push(url, ...(flags.length > 0 ? flags : MPV_SMOOTH_DEFAULTS))
  }
  return {
    name,
    kind: 'player',
    command: player.command,
    args,
    detached: false,
    // Only report an offset the argv actually carries (a custom binary gets none).
    startSecs: player.how === 'custom' ? null : start,
    ipcSocketPath: ipcArg ? ipcSocketPath : null
  }
}

function openerLaunch(opener: PlayerLaunch, url: string): PlayerLaunch {
  if (isWindows() && opener.command === 'cmd') {
    return { ...opener, args: ['/c', 'start', '', url] }
  }
  return { ...opener, args: [url] }
}

/* ------------------------------------------------------------------ *
 * Direct streams (anime HLS): referer + subtitle + skip times
 * ------------------------------------------------------------------ */

/**
 * mpv argv for a direct HLS stream: the referer goes to every request
 * (playlist, variant playlists, segments, subtitle), the demuxer is forced to
 * HLS, the chosen VTT is loaded, and skip times ride on --script-opts when
 * present. The default smooth flags still apply only with no player_flags.
 */
function buildMpvDirectArgs(
  spec: DirectPlaybackSpec,
  flags: string[],
  startSecs: number | null,
  ipcArg: string | null = null
): string[] {
  const args: string[] = []
  const start = startSecs !== null && startSecs > 0 ? Math.floor(startSecs) : null
  if (start !== null) args.push(`--start=${start}`)
  if (spec.referer) {
    args.push(`--referrer=${spec.referer}`)
    // --referrer covers media requests; the header field also covers the
    // subtitle download on players that do not inherit it.
    args.push(`--http-header-fields=Referer: ${spec.referer}`)
  }
  args.push('--demuxer-lavf-format=hls')
  if (spec.subtitleUrl) args.push(`--sub-file=${spec.subtitleUrl}`)
  args.push(`--force-media-title=${spec.title}`)
  if (ipcArg) args.push(ipcArg)
  const skipOpts = buildSkipScriptOpts(spec.intro, spec.outro)
  if (skipOpts) args.push(`--script-opts=${skipOpts}`)
  args.push(spec.url, ...(flags.length > 0 ? flags : MPV_SMOOTH_DEFAULTS))
  return args
}

/** Build the argv for a known player receiving a direct HLS stream. */
export function buildDirectPlayerLaunch(
  player: InstalledPlayer,
  spec: DirectPlaybackSpec,
  flags: string[],
  startSecs: number | null = null,
  ipcSocketPath: string | null = null
): PlayerLaunch {
  const args: string[] = []
  let name = player.name
  const start = startSecs !== null && startSecs > 0 ? Math.floor(startSecs) : null
  const skipOpts = buildSkipScriptOpts(spec.intro, spec.outro)
  const ipcArg = ipcSocketPath ? mpvIpcOption(player, ipcSocketPath) : null
  if (player.how === 'custom') {
    name = path.basename(player.command)
    args.push(spec.url, ...flags)
  } else if (player.name === 'iina') {
    // iina-cli forwards --mpv-* options to mpv; positional URL stays last.
    if (start !== null) args.push(`--mpv-start=${start}`)
    if (spec.referer) {
      args.push(`--mpv-referrer=${spec.referer}`)
      args.push(`--mpv-http-header-fields=Referer: ${spec.referer}`)
    }
    args.push('--mpv-demuxer-lavf-format=hls')
    if (spec.subtitleUrl) args.push(`--mpv-sub-file=${spec.subtitleUrl}`)
    args.push(`--mpv-force-media-title=${spec.title}`)
    if (ipcArg) args.push(ipcArg)
    if (skipOpts) args.push(`--mpv-script-opts=${skipOpts}`)
    args.push('--no-stdin', '--keep-running', spec.url, ...flags)
    name = 'IINA'
  } else if (player.name === 'vlc') {
    const base = flags.length > 0 ? flags : VLC_SMOOTH_DEFAULTS
    const all = base.includes('--play-and-exit') ? base : [...base, '--play-and-exit']
    if (start !== null) args.push(`--start-time=${start}`)
    if (spec.referer) args.push(`--http-referrer=${spec.referer}`)
    if (spec.subtitleUrl) args.push(`--sub-file=${spec.subtitleUrl}`)
    args.push(spec.url, ...all)
    name = 'VLC'
  } else {
    args.push(...buildMpvDirectArgs(spec, flags, startSecs, ipcArg))
  }
  return {
    name,
    kind: 'player',
    command: player.command,
    args,
    detached: false,
    startSecs: player.how === 'custom' ? null : start,
    ipcSocketPath: ipcArg ? ipcSocketPath : null
  }
}

/**
 * Resolve the launch chain for a direct stream. mpv comes first, then VLC,
 * then IINA, because these can send the Referer header and take the direct
 * flags. The system URL opener is skipped: it cannot send the referer, and
 * every request without it gets 403. An explicit configured player still
 * wins (the user asked for it).
 */
export function resolveDirectLaunchChain(
  preference: string,
  fallbacks: string[],
  spec: DirectPlaybackSpec,
  flags: string[],
  startSecs: number | null = null,
  ipcSocketPath: string | null = null
): { chain: PlayerLaunch[]; note?: string } {
  const installed = cachedInstalledPlayers()
  const byName = new Map(installed.map(p => [p.name, p]))
  const chain: PlayerLaunch[] = []
  let note: string | undefined
  const pref = (preference ?? '').trim()

  if (pref && pref !== 'system') {
    if (byName.has(pref)) {
      chain.push(buildDirectPlayerLaunch(byName.get(pref)!, spec, flags, startSecs, ipcSocketPath))
    } else if (pref.includes('/') || pref.includes('\\')) {
      if (isExecutable(pref)) {
        chain.push(
          buildDirectPlayerLaunch(
            { name: path.basename(pref), command: pref, how: 'custom' },
            spec,
            flags,
            startSecs,
            ipcSocketPath
          )
        )
      } else {
        note = `configured player "${pref}" does not exist — falling back to mpv/vlc/iina`
      }
    } else {
      note = `configured player "${pref}" is not installed — falling back to mpv/vlc/iina`
    }
  }

  for (const name of ['mpv', 'vlc', 'iina', ...fallbacks]) {
    const player = byName.get(name)
    if (!player) continue
    const launch = buildDirectPlayerLaunch(player, spec, flags, startSecs, ipcSocketPath)
    if (!chain.some(c => c.command === launch.command)) chain.push(launch)
  }
  return { chain, note }
}

/** Candidate directories where mpv loads user scripts from. */
export function mpvSkipScriptDirs(): string[] {
  const home = os.homedir()
  const dirs: string[] = []
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) dirs.push(path.join(xdg, 'mpv', 'scripts'))
  if (isWindows()) {
    const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
    dirs.push(path.join(appData, 'mpv', 'scripts'))
  } else {
    dirs.push(path.join(home, '.config', 'mpv', 'scripts'))
    if (isMac()) dirs.push(path.join(home, 'Library', 'Application Support', 'mpv', 'scripts'))
  }
  return dirs
}

/**
 * Best-effort check for an installed mpv skip script (ani-skip or similar).
 * A missing script never blocks the launch: it only changes the UI note.
 */
export function hasMpvSkipScript(dirs: string[] = mpvSkipScriptDirs()): boolean {
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/skip/i.test(name) && /\.(lua|js)$/i.test(name)) return true
      }
    } catch {
      /* directory missing or unreadable */
    }
  }
  return false
}

/**
 * Resolve the ordered chain of launch attempts:
 *   1. CLI/config preference (system opener, known player, or custom path)
 *   2. configured fallbacks (default: mpv → vlc → iina)
 * If nothing resolves, the chain is empty and the caller should surface the URL.
 */
export function resolveLaunchChain(
  preference: string,
  fallbacks: string[],
  url: string,
  flags: string[],
  startSecs: number | null = null,
  ipcSocketPath: string | null = null
): { chain: PlayerLaunch[]; note?: string } {
  const installed = cachedInstalledPlayers()
  const byName = new Map(installed.map(p => [p.name, p]))
  const chain: PlayerLaunch[] = []
  let note: string | undefined

  const pref = (preference ?? '').trim()
  if (!pref || pref === 'system') {
    const opener = systemOpener()
    if (opener) {
      chain.push(openerLaunch(opener, url))
    } else {
      note = 'no system opener found (xdg-open missing) — falling back to detected players'
    }
  } else if (byName.has(pref)) {
    chain.push(buildPlayerLaunch(byName.get(pref)!, url, flags, startSecs, ipcSocketPath))
  } else if (pref.includes('/') || pref.includes('\\')) {
    if (isExecutable(pref)) {
      chain.push(
        buildPlayerLaunch(
          { name: path.basename(pref), command: pref, how: 'custom' },
          url,
          flags,
          startSecs,
          ipcSocketPath
        )
      )
    } else {
      note = `configured player "${pref}" does not exist — falling back`
    }
  } else {
    note = `configured player "${pref}" is not installed — falling back`
  }

  for (const fb of fallbacks) {
    const player = byName.get(fb)
    if (player) {
      const launch = buildPlayerLaunch(player, url, flags, startSecs, ipcSocketPath)
      if (!chain.some(c => c.command === launch.command)) chain.push(launch)
    }
  }
  return { chain, note }
}

export interface SpawnResult {
  child: ChildProcess | null
  launch: PlayerLaunch | null
  error: string | null
}

/**
 * Debug-log argv: resolved stream URLs carry CDN tokens and relay URLs carry
 * session tokens, so every http(s) URL is replaced before it reaches the log.
 */
export function redactUrlArgs(args: readonly string[]): string[] {
  return args.map(arg => arg.replace(/https?:\/\/[^\s"']+/gi, '<url>'))
}

/**
 * Try every launch in the chain until one spawns cleanly (handles ENOENT
 * races and half-installed players). Returns null child when all failed.
 */
export function trySpawnPlayer(chain: PlayerLaunch[]): Promise<SpawnResult> {
  return new Promise(resolve => {
    const attempts = [...chain]
    const attemptNext = (): void => {
      const launch = attempts.shift()
      if (!launch) {
        log('player:none-launchable')
        resolve({ child: null, launch: null, error: 'no launchable player found' })
        return
      }
      let settled = false
      let child: ChildProcess
      log('player:spawn', {
        name: launch.name,
        command: launch.command,
        args: redactUrlArgs(launch.args),
        detached: launch.detached
      })
      try {
        child = spawn(launch.command, launch.args, {
          stdio: 'ignore',
          windowsHide: true,
          detached: false
        })
      } catch (err) {
        logError('player:spawn-threw', err, { name: launch.name })
        attemptNext()
        return
      }
      const onError = (err: Error): void => {
        if (settled) return
        settled = true
        logError('player:spawn-failed', err, { name: launch.name }) // ENOENT etc. — try the next candidate
        attemptNext()
      }
      child.on('error', onError)
      // Give the loop a beat: spawn failures surface on the next ticks.
      setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ child, launch, error: null })
      }, 60)
    }
    attemptNext()
  })
}

/** Best-effort graceful kill; force-escalates after a grace period. */
export function killPlayer(child: ChildProcess | null | undefined): Promise<void> {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    let done = false
    const finish = (): void => {
      if (!done) {
        done = true
        resolve()
      }
    }
    child.once('exit', finish)
    try {
      child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        // v1.3.1: Windows used to taskkill /T /F immediately after SIGTERM,
        // which nullified the whole grace period. Force the tree only after
        // the player has had a real chance to close itself.
        if (isWindows() && child.pid) {
          try {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true
            })
          } catch {
            /* best effort */
          }
        }
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }
      setTimeout(finish, 200)
    }, 1500)
  })
}
