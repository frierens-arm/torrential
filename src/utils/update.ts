/**
 * `torrential -U` / `--update` — update this install from GitHub, in place.
 *
 * Like `ani-cli -U`, it talks to the upstream repository directly so the user
 * never has to clone and build by hand again:
 *
 *  - A git checkout is fast-forwarded from its upstream branch (or `origin`
 *    when no upstream is set), then dependencies are installed if the lock
 *    changed and `npm run build` regenerates `dist/` (which `npm link` runs).
 *  - Any other install (an unpacked package without `.git`) compares its
 *    version with `main` on GitHub, downloads the source archive, builds it
 *    in a temp directory, and swaps the published files into place.
 *
 * The running process keeps its old code; the next launch is the new version.
 * A dirty checkout is never touched, and a diverged branch is never reset —
 * both stop with a clear message instead.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { VERSION } from '../version.js'

export const REPO_OWNER = 'frierens-arm'
export const REPO_NAME = 'torrential'
export const UPDATE_BRANCH = 'main'

/** Files/directories from the package that make up an installed torrential. */
const PACKAGE_ENTRIES = ['dist', 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'docs']

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface CommandOptions {
  cwd: string
  /** Stream child output to the terminal instead of capturing it. */
  inherit?: boolean
}

/** Runs one child process. Injected by tests; the default spawns for real. */
export type CommandRunner = (command: string, args: string[], options: CommandOptions) => Promise<CommandResult>

export interface UpdateOptions {
  /** Package root to update. Defaults to the checkout/module this file runs from. */
  root?: string
  /** Branch fetched for non-git installs (default `main`). */
  branch?: string
  /** Progress lines. Defaults to stdout. */
  print?: (line: string) => void
  /** Failure lines. Defaults to stderr. */
  printError?: (line: string) => void
  /** Injected command runner (tests). */
  run?: CommandRunner
  /** Injected fetch (tests). */
  fetchImpl?: typeof fetch
}

export interface UpdateResult {
  ok: boolean
  action: 'updated' | 'up-to-date' | 'rebuilt' | 'error'
  from?: string
  to?: string
  error?: string
}

/* ------------------------------------------------------------------ *
 * Version helpers
 * ------------------------------------------------------------------ */

interface Semver {
  core: [number, number, number]
  pre: string | null
}

function parseSemver(value: string): Semver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ?? null
  }
}

export function isValidVersion(value: string): boolean {
  return parseSemver(value) !== null
}

/**
 * Compare two semver strings. Returns < 0 when `a` is older, 0 when equal,
 * > 0 when `a` is newer. Throws on strings that are not semver.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) throw new Error(`invalid version: ${left ? b : a}`)
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1
  }
  if (left.pre === right.pre) return 0
  if (left.pre === null) return 1
  if (right.pre === null) return -1
  return left.pre < right.pre ? -1 : 1
}

/** True when `candidate` is a newer release than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0
}

/* ------------------------------------------------------------------ *
 * Install layout helpers
 * ------------------------------------------------------------------ */

/** Package root: src/utils/update.ts and dist/utils/update.js are both 2 levels deep. */
export function updateRootFromModule(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
}

/** True when `root` is a git checkout (a normal clone or a worktree). */
export function isGitCheckout(root: string): boolean {
  return fs.existsSync(path.join(root, '.git'))
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function packageVersion(pkg: Record<string, unknown> | null): string | null {
  if (!pkg || typeof pkg.version !== 'string') return null
  const version = pkg.version.trim()
  return isValidVersion(version) ? version : null
}

function hasRuntimeDependencies(pkg: Record<string, unknown>, other: Record<string, unknown>): boolean {
  return (
    !isDeepStrictEqual(pkg.dependencies ?? {}, other.dependencies ?? {}) ||
    !isDeepStrictEqual(pkg.overrides ?? {}, other.overrides ?? {})
  )
}

function hasCliBundle(root: string): boolean {
  return fs.existsSync(path.join(root, 'dist', 'cli.js'))
}

function hasModules(root: string): boolean {
  return fs.existsSync(path.join(root, 'node_modules'))
}

/** Last non-empty line of a command's error output; git puts the reason there. */
function reason(res: CommandResult): string {
  const text = `${res.stderr}\n${res.stdout}`
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  return lines.length > 0 ? lines[lines.length - 1] : ''
}

/** The single top-level directory GitHub's source archive unpacks into. */
function extractedSourceRoot(extractDir: string): string | null {
  if (fs.existsSync(path.join(extractDir, 'package.json'))) return extractDir
  try {
    const dirs = fs
      .readdirSync(extractDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(extractDir, entry.name))
    for (const dir of dirs) {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    }
  } catch {
    /* fall through */
  }
  return null
}

function encodedBranchPath(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/')
}

/* ------------------------------------------------------------------ *
 * Default child-process runner
 * ------------------------------------------------------------------ */

const defaultRun: CommandRunner = (command, args, options) =>
  new Promise(resolve => {
    // npm on Windows is a .cmd shim, which Node can only launch through a shell.
    // Its args are plain flags, so shell quoting is not a concern there. git
    // and tar are real executables and keep their cwd/args intact without one.
    const useShell = process.platform === 'win32' && command === 'npm'
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(useShell ? 'npm.cmd' : command, args, {
        cwd: options.cwd,
        shell: useShell,
        stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: (err as Error).message })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('error', err => {
      resolve({ code: 127, stdout, stderr: stderr || err.message })
    })
    child.once('close', code => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })

/* ------------------------------------------------------------------ *
 * Updater
 * ------------------------------------------------------------------ */

interface UpdateContext {
  root: string
  branch: string
  localVersion: string
  localPkg: Record<string, unknown>
  out: (line: string) => void
  run: CommandRunner
  fetchImpl: typeof fetch
  fail: (message: string) => UpdateResult
}

/**
 * Update the torrential install at `options.root` (or the one this module
 * belongs to). Prints progress through `options.print`/`options.printError`.
 */
export async function runUpdate(options: UpdateOptions = {}): Promise<UpdateResult> {
  const root = path.resolve(options.root ?? updateRootFromModule())
  const out =
    options.print ??
    ((line: string): void => {
      process.stdout.write(line + '\n')
    })
  const printError =
    options.printError ??
    ((line: string): void => {
      process.stderr.write(line + '\n')
    })
  const fail = (message: string): UpdateResult => {
    printError(`✗ update failed: ${message}`)
    return { ok: false, action: 'error', error: message }
  }

  const localPkg = readPackageJson(root)
  if (!localPkg) {
    return fail(`no package.json at ${root} — cannot tell which torrential install to update`)
  }
  const localVersion = packageVersion(localPkg) ?? VERSION

  out(`torrential ${localVersion} — checking for updates…`)

  const context: UpdateContext = {
    root,
    branch: options.branch ?? UPDATE_BRANCH,
    localVersion,
    localPkg,
    out,
    run: options.run ?? defaultRun,
    fetchImpl: options.fetchImpl ?? fetch,
    fail
  }

  return isGitCheckout(root) ? updateFromGit(context) : updateFromArchive(context)
}

async function updateFromGit(ctx: UpdateContext): Promise<UpdateResult> {
  const { root, localVersion, out, run, fail } = ctx
  const git = (args: string[]): Promise<CommandResult> =>
    run('git', ['-C', root, ...args], { cwd: root })

  const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branchRes.code !== 0) {
    return fail(
      `git is not usable here (${reason(branchRes) || 'git failed'}) — install git or re-clone the repository`
    )
  }
  const currentBranch = branchRes.stdout.trim()
  if (!currentBranch || currentBranch === 'HEAD') {
    return fail('this checkout is on a detached HEAD — check out a branch (git checkout main) and retry')
  }

  const status = await git(['status', '--porcelain', '--untracked-files=no'])
  if (status.code !== 0) {
    return fail(`could not inspect the checkout: ${reason(status) || 'git status failed'}`)
  }
  if (status.stdout.trim().length > 0) {
    return fail(`local changes in ${root} — commit or stash them before updating`)
  }

  // Follow the branch's configured upstream; a fresh clone without one falls
  // back to origin/<branch> so `-U` still works on a one-line repository.
  let remote = 'origin'
  let remoteBranch = currentBranch
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (upstream.code === 0) {
    const full = upstream.stdout.trim()
    const slash = full.indexOf('/')
    if (slash > 0) {
      remote = full.slice(0, slash)
      remoteBranch = full.slice(slash + 1)
    }
  }

  const oldHeadRes = await git(['rev-parse', 'HEAD'])
  if (oldHeadRes.code !== 0) {
    return fail(`could not read the current commit: ${reason(oldHeadRes) || 'git rev-parse failed'}`)
  }
  const oldHead = oldHeadRes.stdout.trim()

  out(`  fetching ${remote}/${remoteBranch}…`)
  const fetchRes = await git(['fetch', '--quiet', remote, remoteBranch])
  if (fetchRes.code !== 0) {
    return fail(
      `could not fetch ${remote}/${remoteBranch} from GitHub: ${reason(fetchRes) || 'git fetch failed'}`
    )
  }
  const fetchedRes = await git(['rev-parse', 'FETCH_HEAD'])
  if (fetchedRes.code !== 0) return fail('git did not report the fetched commit')
  const fetchedHead = fetchedRes.stdout.trim()

  let merged = false
  let changedFiles: string[] = []
  if (fetchedHead !== oldHead) {
    const mergeRes = await git(['merge', '--ff-only', 'FETCH_HEAD'])
    const headAfterRes = await git(['rev-parse', 'HEAD'])
    const headAfter = headAfterRes.code === 0 ? headAfterRes.stdout.trim() : oldHead
    if (mergeRes.code !== 0) {
      return fail(
        `cannot fast-forward ${currentBranch} to ${remote}/${remoteBranch} — the branch has diverged; reconcile it manually (git pull) and retry` +
          (reason(mergeRes) ? ` (${reason(mergeRes)})` : '')
      )
    }
    // A branch that is ahead of upstream merges cleanly without moving HEAD.
    if (headAfter !== oldHead) {
      merged = true
      const diffRes = await git(['diff', '--name-only', oldHead, headAfter])
      changedFiles =
        diffRes.code === 0
          ? diffRes.stdout
              .split(/\r?\n/)
              .map(line => line.trim())
              .filter(Boolean)
          : []
    }
  }

  const installNeeded =
    !hasModules(root) ||
    changedFiles.includes('package.json') ||
    changedFiles.includes('package-lock.json')
  const buildNeeded = merged || !hasCliBundle(root)

  if (!installNeeded && !buildNeeded) {
    out(`✓ torrential is up to date (${localVersion})`)
    return { ok: true, action: 'up-to-date', from: localVersion, to: localVersion }
  }

  if (installNeeded) {
    out('  installing dependencies…')
    const installRes = await run('npm', ['install', '--no-audit', '--no-fund'], {
      cwd: root,
      inherit: true
    })
    if (installRes.code !== 0) {
      return fail('npm install failed — fix the error above and run torrential -U again')
    }
  }

  if (buildNeeded) {
    out('  building…')
    const buildRes = await run('npm', ['run', 'build'], { cwd: root, inherit: true })
    if (buildRes.code !== 0) {
      return fail(
        merged
          ? 'the update was pulled, but the build failed — run "npm install && npm run build" in the checkout and check the error above'
          : 'the build failed — run "npm install && npm run build" in the checkout and check the error above'
      )
    }
  }

  if (!hasCliBundle(root)) {
    return fail(`the build finished but ${path.join(root, 'dist', 'cli.js')} is missing`)
  }

  const newVersion = packageVersion(readPackageJson(root)) ?? localVersion

  if (merged) {
    if (newVersion !== localVersion) out(`✓ torrential updated: ${localVersion} → ${newVersion}`)
    else out(`✓ torrential updated to the latest commit (${newVersion})`)
    return { ok: true, action: 'updated', from: localVersion, to: newVersion }
  }

  out(`✓ torrential is up to date (${localVersion}) — local build refreshed`)
  return { ok: true, action: 'rebuilt', from: localVersion, to: localVersion }
}

async function updateFromArchive(ctx: UpdateContext): Promise<UpdateResult> {
  const { root, branch, localVersion, localPkg, out, run, fetchImpl, fail } = ctx
  const branchPath = encodedBranchPath(branch)
  const rawBase = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${branchPath}`
  const archiveUrl = `https://codeload.github.com/${REPO_OWNER}/${REPO_NAME}/tar.gz/refs/heads/${branchPath}`
  const headers = { 'User-Agent': `torrential/${localVersion}`, 'Cache-Control': 'no-cache' }

  out(`  checking GitHub ${REPO_OWNER}/${REPO_NAME}@${branch}…`)
  let remotePkg: Record<string, unknown>
  try {
    const res = await fetchImpl(`${rawBase}/package.json`, {
      headers,
      signal: AbortSignal.timeout(20_000)
    })
    if (!res.ok) {
      return fail(`GitHub answered HTTP ${res.status} for ${REPO_OWNER}/${REPO_NAME}@${branch}`)
    }
    const parsed: unknown = await res.json()
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail('GitHub returned an unreadable package.json for torrential')
    }
    remotePkg = parsed as Record<string, unknown>
  } catch (err) {
    return fail(`could not reach GitHub: ${(err as Error).message}`)
  }

  const remoteVersion = packageVersion(remotePkg)
  if (!remoteVersion) {
    return fail(`GitHub returned an invalid version (${JSON.stringify(remotePkg.version)})`)
  }
  if (!isNewerVersion(remoteVersion, localVersion) && hasCliBundle(root)) {
    out(`✓ torrential is up to date (${localVersion})`)
    return { ok: true, action: 'up-to-date', from: localVersion, to: localVersion }
  }

  out(`  downloading ${REPO_OWNER}/${REPO_NAME}@${branch} (${remoteVersion})…`)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-update-'))
  try {
    let bytes: ArrayBuffer
    try {
      const res = await fetchImpl(archiveUrl, { headers, signal: AbortSignal.timeout(120_000) })
      if (!res.ok) return fail(`could not download the update (HTTP ${res.status})`)
      bytes = await res.arrayBuffer()
    } catch (err) {
      return fail(`could not download the update: ${(err as Error).message}`)
    }

    const archivePath = path.join(tempDir, 'source.tar.gz')
    fs.writeFileSync(archivePath, Buffer.from(bytes))
    const extractDir = path.join(tempDir, 'extract')
    fs.mkdirSync(extractDir)
    const tarRes = await run('tar', ['-xzf', archivePath, '-C', extractDir], { cwd: tempDir })
    if (tarRes.code !== 0) {
      return fail(`could not unpack the download (tar is required): ${reason(tarRes) || 'tar failed'}`)
    }

    const sourceDir = extractedSourceRoot(extractDir)
    const sourcePkg = sourceDir ? readPackageJson(sourceDir) : null
    const sourceVersion = packageVersion(sourcePkg)
    if (!sourceDir || !sourcePkg || !sourceVersion) {
      return fail('the downloaded archive did not contain a valid torrential package')
    }
    if (compareVersions(sourceVersion, localVersion) < 0) {
      return fail(`the download contained an older version (${sourceVersion}) than the installed one (${localVersion})`)
    }

    out('  installing build dependencies…')
    const installRes = await run('npm', ['install', '--no-audit', '--no-fund'], {
      cwd: sourceDir,
      inherit: true
    })
    if (installRes.code !== 0) {
      return fail('npm install failed while preparing the update — check the error above')
    }

    out('  building…')
    const buildRes = await run('npm', ['run', 'build'], { cwd: sourceDir, inherit: true })
    if (buildRes.code !== 0) {
      return fail('npm run build failed while preparing the update — check the error above')
    }
    if (!hasCliBundle(sourceDir)) {
      return fail('the update built without dist/cli.js — refusing to install an incomplete package')
    }

    const depsChanged = hasRuntimeDependencies(localPkg, sourcePkg)
    try {
      for (const entry of PACKAGE_ENTRIES) {
        const from = path.join(sourceDir, entry)
        if (!fs.existsSync(from)) continue
        const to = path.join(root, entry)
        if (entry === 'dist') fs.rmSync(to, { recursive: true, force: true })
        fs.cpSync(from, to, { recursive: true, force: true })
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        return fail(
          `no write permission to ${root} — move the install to a directory you own, or pull manually with git`
        )
      }
      return fail(`could not write the update to ${root}: ${(err as Error).message}`)
    }

    if (depsChanged || !hasModules(root)) {
      out('  installing runtime dependencies…')
      const depRes = await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: root,
        inherit: true
      })
      if (depRes.code !== 0) {
        return fail(
          `dependencies did not install — run "npm install --omit=dev" in ${root} and check the error above`
        )
      }
    }

    if (sourceVersion !== localVersion) {
      out(`✓ torrential updated: ${localVersion} → ${sourceVersion}`)
      return { ok: true, action: 'updated', from: localVersion, to: sourceVersion }
    }
    out(`✓ torrential rebuilt (${sourceVersion})`)
    return { ok: true, action: 'rebuilt', from: localVersion, to: sourceVersion }
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      /* temp cleanup is best effort */
    }
  }
}
