import { describe, it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compareVersions,
  isGitCheckout,
  isNewerVersion,
  isValidVersion,
  runUpdate,
  updateRootFromModule,
  type CommandResult,
  type CommandRunner
} from '../src/utils/update.js'

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

interface RecordedCall {
  command: string
  args: string[]
  cwd: string
  inherit?: boolean
}

function makeInstall(
  t: TestContext,
  version = '2.4.1',
  opts: { git?: boolean; deps?: Record<string, string>; dist?: boolean } = {}
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-update-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'torrential',
        version,
        dependencies: opts.deps ?? { ink: '^5.0.1' },
        scripts: { build: 'tsc' }
      },
      null,
      2
    ) + '\n'
  )
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
  if (opts.dist !== false) {
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(root, 'dist', 'cli.js'), '// old cli\n')
  }
  if (opts.git) fs.mkdirSync(path.join(root, '.git'))
  return root
}

function readVersion(root: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }
  return pkg.version
}

interface GitScenario {
  branch?: string
  status?: string
  upstream?: string | null
  oldHead?: string
  fetchedHead?: string
  /** HEAD after a successful merge; defaults to fetchedHead. */
  headAfterMerge?: string
  /** Version written to package.json when HEAD moves, like a real pull. */
  mergedVersion?: string
  merge?: { code: number; stderr?: string }
  changedFiles?: string[]
  fetch?: { code: number; stderr?: string }
}

function gitRunner(root: string, scenario: GitScenario) {
  const calls: RecordedCall[] = []
  const state = {
    head: scenario.oldHead ?? 'aaaaaaa',
    branch: scenario.branch ?? 'main'
  }
  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
  const runner: CommandRunner = async (command, args, options) => {
    calls.push({ command, args: [...args], cwd: options.cwd, inherit: options.inherit })
    if (command === 'npm') {
      if (args[0] === 'run' && args[1] === 'build') {
        fs.mkdirSync(path.join(options.cwd, 'dist'), { recursive: true })
        fs.writeFileSync(path.join(options.cwd, 'dist', 'cli.js'), '// built\n')
      }
      return ok()
    }
    if (command !== 'git') return { code: 1, stdout: '', stderr: `unexpected command ${command}` }
    const rest = args.slice(2) // drop "-C <root>"
    const key = rest.join(' ')
    if (key === 'rev-parse --abbrev-ref HEAD') return ok(state.branch + '\n')
    if (key === 'status --porcelain --untracked-files=no') return ok(scenario.status ?? '')
    if (key === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') {
      return scenario.upstream === null
        ? { code: 128, stdout: '', stderr: 'fatal: no upstream configured' }
        : ok((scenario.upstream ?? 'origin/main') + '\n')
    }
    if (key === 'rev-parse HEAD') return ok(state.head + '\n')
    if (rest[0] === 'fetch') {
      if (scenario.fetch) {
        return { code: scenario.fetch.code, stdout: '', stderr: scenario.fetch.stderr ?? 'fetch failed' }
      }
      return ok()
    }
    if (key === 'rev-parse FETCH_HEAD') {
      return ok((scenario.fetchedHead ?? scenario.oldHead ?? 'aaaaaaa') + '\n')
    }
    if (key === 'merge --ff-only FETCH_HEAD') {
      if (scenario.merge && scenario.merge.code !== 0) {
        return {
          code: scenario.merge.code,
          stdout: '',
          stderr: scenario.merge.stderr ?? 'fatal: Not possible to fast-forward, aborting.'
        }
      }
      const target = scenario.fetchedHead ?? scenario.oldHead ?? 'aaaaaaa'
      const after = scenario.headAfterMerge ?? target
      if (after !== state.head) {
        state.head = after
        if (scenario.mergedVersion) {
          const pkgPath = path.join(root, 'package.json')
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }
          pkg.version = scenario.mergedVersion
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
        }
      }
      return ok('Updating...\n')
    }
    if (rest[0] === 'diff' && rest[1] === '--name-only') {
      return ok((scenario.changedFiles ?? []).join('\n'))
    }
    return { code: 1, stdout: '', stderr: `unexpected git ${key}` }
  }
  return { runner, calls, state }
}

function archiveFetch(responses: {
  raw: unknown
  rawStatus?: number
  archive?: Uint8Array
  archiveStatus?: number
  error?: Error
}) {
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    if (responses.error) throw responses.error
    if (url.endsWith('/package.json')) {
      return new Response(JSON.stringify(responses.raw), {
        status: responses.rawStatus ?? 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    return new Response(responses.archive ?? new Uint8Array([1, 2, 3]), {
      status: responses.archiveStatus ?? 200
    })
  }) as typeof fetch
  return { fetchImpl, urls }
}

function archiveRunner(
  extractedVersion: string,
  opts: { deps?: Record<string, string> } = {}
) {
  const calls: RecordedCall[] = []
  const runner: CommandRunner = async (command, args, options) => {
    calls.push({ command, args: [...args], cwd: options.cwd, inherit: options.inherit })
    if (command === 'tar') {
      const cIndex = args.indexOf('-C')
      const extractDir = cIndex >= 0 ? (args[cIndex + 1] as string) : options.cwd
      const top = path.join(extractDir, 'torrential-main')
      fs.mkdirSync(path.join(top, 'dist'), { recursive: true })
      fs.writeFileSync(
        path.join(top, 'package.json'),
        JSON.stringify(
          {
            name: 'torrential',
            version: extractedVersion,
            dependencies: opts.deps ?? { ink: '^5.0.1' },
            scripts: { build: 'tsc' }
          },
          null,
          2
        )
      )
      fs.writeFileSync(path.join(top, 'dist', 'cli.js'), `// v${extractedVersion}\n`)
      fs.writeFileSync(path.join(top, 'dist', 'new-file.js'), '// new\n')
      fs.writeFileSync(path.join(top, 'README.md'), '# readme\n')
      fs.mkdirSync(path.join(top, 'src'), { recursive: true })
      fs.writeFileSync(path.join(top, 'src', 'internal.ts'), '// source only\n')
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'npm') return { code: 0, stdout: '', stderr: '' }
    return { code: 1, stdout: '', stderr: `unexpected command ${command}` }
  }
  return { runner, calls }
}

/* ------------------------------------------------------------------ *
 * Version helpers
 * ------------------------------------------------------------------ */

describe('update version helpers', () => {
  it('compares semver numbers numerically', () => {
    assert.equal(compareVersions('2.4.1', '2.4.1'), 0)
    assert.equal(compareVersions('2.5.0', '2.4.1'), 1)
    assert.equal(compareVersions('2.4.1', '2.4.2'), -1)
    assert.equal(compareVersions('2.10.0', '2.9.9'), 1)
    assert.equal(compareVersions('10.0.0', '9.99.99'), 1)
  })

  it('orders prereleases before the release and accepts a v prefix', () => {
    assert.ok(compareVersions('2.5.0-rc.1', '2.5.0') < 0)
    assert.ok(compareVersions('2.5.0', '2.5.0-rc.1') > 0)
    assert.equal(compareVersions('v2.4.1', '2.4.1'), 0)
    assert.equal(isNewerVersion('v2.5.0', '2.4.1'), true)
    assert.equal(isNewerVersion('2.4.1', '2.4.1'), false)
  })

  it('flags invalid versions instead of guessing', () => {
    assert.equal(isValidVersion('2.4.1'), true)
    assert.equal(isValidVersion('2.5.0-beta.1'), true)
    assert.equal(isValidVersion('next'), false)
    assert.equal(isValidVersion('2.4'), false)
    assert.throws(() => compareVersions('2.4', '2.4.1'), /invalid version/)
  })
})

describe('update install detection', () => {
  it('resolves the package root from this module', () => {
    assert.ok(fs.existsSync(path.join(updateRootFromModule(), 'package.json')))
  })

  it('detects a git checkout by its .git entry', (t) => {
    const gitRoot = makeInstall(t, '2.4.1', { git: true })
    const plainRoot = makeInstall(t, '2.4.1')
    assert.equal(isGitCheckout(gitRoot), true)
    assert.equal(isGitCheckout(plainRoot), false)
  })
})

/* ------------------------------------------------------------------ *
 * Git checkout flow
 * ------------------------------------------------------------------ */

describe('runUpdate on a git checkout', () => {
  it('fast-forwards, installs when the lockfile changed, and rebuilds', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const scenario: GitScenario = {
      oldHead: '1111111',
      fetchedHead: '2222222',
      mergedVersion: '2.5.0',
      changedFiles: ['package.json', 'package-lock.json', 'src/cli.tsx']
    }
    const { runner, calls } = gitRunner(root, scenario)
    const out: string[] = []
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: line => out.push(line),
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'updated')
    assert.equal(result.from, '2.4.1')
    assert.equal(result.to, '2.5.0')
    assert.equal(readVersion(root), '2.5.0')
    assert.deepEqual(errs, [])
    const text = out.join('\n')
    assert.match(text, /checking for updates/)
    assert.match(text, /fetching origin\/main/)
    assert.match(text, /torrential updated: 2\.4\.1 → 2\.5\.0/)

    const npmCalls = calls.filter(call => call.command === 'npm')
    assert.deepEqual(
      npmCalls.map(call => call.args.slice(0, 2).join(' ')),
      ['install --no-audit', 'run build']
    )
    for (const call of npmCalls) {
      assert.equal(call.cwd, root)
      assert.equal(call.inherit, true)
    }
  })

  it('skips npm install when only source files changed', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner, calls } = gitRunner(root, {
      oldHead: '1111111',
      fetchedHead: '2222222',
      mergedVersion: '2.5.0',
      changedFiles: ['src/cli.tsx']
    })
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'updated')
    const npmCalls = calls.filter(call => call.command === 'npm')
    assert.deepEqual(
      npmCalls.map(call => call.args.join(' ')),
      ['run build']
    )
  })

  it('reports up to date and does not install or build when nothing changed', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner, calls } = gitRunner(root, { oldHead: '1111111', fetchedHead: '1111111' })
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'up-to-date')
    assert.equal(result.from, '2.4.1')
    assert.equal(result.to, '2.4.1')
    assert.match(out.join('\n'), /torrential is up to date \(2\.4\.1\)/)
    assert.equal(calls.some(call => call.command === 'npm'), false)
    assert.equal(calls.some(call => call.args.includes('merge')), false)
    assert.equal(calls.some(call => call.args.includes('diff')), false)
  })

  it('treats a branch that is ahead of upstream as up to date', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner, calls } = gitRunner(root, {
      oldHead: '3333333',
      fetchedHead: '2222222',
      headAfterMerge: '3333333'
    })
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'up-to-date')
    assert.equal(calls.some(call => call.command === 'npm'), false)
  })

  it('refuses to touch a checkout with local changes', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner, calls } = gitRunner(root, {
      oldHead: '1111111',
      fetchedHead: '2222222',
      status: ' M src/cli.tsx\n'
    })
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: () => undefined,
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, false)
    assert.equal(result.action, 'error')
    assert.match(result.error ?? '', /local changes/)
    assert.match(errs.join('\n'), /commit or stash/)
    assert.equal(calls.some(call => call.args.includes('fetch')), false)
    assert.equal(calls.some(call => call.command === 'npm'), false)
  })

  it('refuses a diverged branch without resetting it', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner, calls } = gitRunner(root, {
      oldHead: '1111111',
      fetchedHead: '2222222',
      merge: { code: 128, stderr: 'fatal: Not possible to fast-forward, aborting.' }
    })
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: () => undefined,
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /cannot fast-forward main to origin\/main/)
    assert.match(errs.join('\n'), /diverged/)
    assert.equal(calls.some(call => call.command === 'npm'), false)
    assert.equal(readVersion(root), '2.4.1')
  })

  it('refuses a detached HEAD with a way forward', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner } = gitRunner(root, { branch: 'HEAD' })
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: () => undefined,
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /detached HEAD/)
    assert.match(errs.join('\n'), /git checkout main/)
  })

  it('reports a fetch failure with the git reason', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true })
    const { runner } = gitRunner(root, {
      oldHead: '1111111',
      fetchedHead: '2222222',
      fetch: { code: 128, stderr: "fatal: unable to access 'https://github.com/': Could not resolve host" }
    })

    const result = await runUpdate({
      root,
      run: runner,
      print: () => undefined,
      printError: () => undefined
    })

    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /could not fetch origin\/main from GitHub/)
    assert.match(result.error ?? '', /Could not resolve host/)
  })

  it('follows a non-origin upstream and uses origin/<branch> when none is set', async (t) => {
    const upstreamRoot = makeInstall(t, '2.4.1', { git: true })
    const upstream = gitRunner(upstreamRoot, {
      oldHead: '1111111',
      fetchedHead: '1111111',
      upstream: 'upstream/stable'
    })
    await runUpdate({
      root: upstreamRoot,
      run: upstream.runner,
      print: () => undefined,
      printError: () => undefined
    })
    assert.ok(upstream.calls.some(call => call.args.includes('upstream') && call.args.includes('stable')))

    const noUpstreamRoot = makeInstall(t, '2.4.1', { git: true })
    const noUpstream = gitRunner(noUpstreamRoot, {
      oldHead: '1111111',
      fetchedHead: '1111111',
      upstream: null,
      branch: 'dev'
    })
    await runUpdate({
      root: noUpstreamRoot,
      run: noUpstream.runner,
      print: () => undefined,
      printError: () => undefined
    })
    assert.ok(noUpstream.calls.some(call => call.args.includes('fetch') && call.args.includes('origin') && call.args.includes('dev')))
  })

  it('rebuilds a missing dist on an up-to-date checkout', async (t) => {
    const root = makeInstall(t, '2.4.1', { git: true, dist: false })
    const { runner, calls } = gitRunner(root, { oldHead: '1111111', fetchedHead: '1111111' })
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'rebuilt')
    assert.ok(fs.existsSync(path.join(root, 'dist', 'cli.js')))
    assert.deepEqual(
      calls.filter(call => call.command === 'npm').map(call => call.args.join(' ')),
      ['run build']
    )
    assert.match(out.join('\n'), /local build refreshed/)
  })
})

/* ------------------------------------------------------------------ *
 * Non-git (archive) flow
 * ------------------------------------------------------------------ */

describe('runUpdate on a non-git install', () => {
  it('reports up to date without downloading the archive', async (t) => {
    const root = makeInstall(t, '2.4.1')
    const { fetchImpl, urls } = archiveFetch({ raw: { name: 'torrential', version: '2.4.1' } })
    const { runner, calls } = archiveRunner('2.4.1')
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      fetchImpl,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'up-to-date')
    assert.match(out.join('\n'), /torrential is up to date \(2\.4\.1\)/)
    assert.equal(urls.length, 1)
    assert.ok(urls[0]?.endsWith('/frierens-arm/torrential/main/package.json'))
    assert.equal(calls.length, 0)
  })

  it('downloads, builds and swaps the published files in', async (t) => {
    const root = makeInstall(t, '2.4.1', { deps: { ink: '^5.0.1' } })
    fs.writeFileSync(path.join(root, 'dist', 'old-file.js'), '// stale\n')
    const { fetchImpl, urls } = archiveFetch({
      raw: { name: 'torrential', version: '2.5.0' },
      archive: new Uint8Array([31, 139, 8, 0])
    })
    const { runner, calls } = archiveRunner('2.5.0', { deps: { ink: '^5.0.2' } })
    const out: string[] = []
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      fetchImpl,
      print: line => out.push(line),
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'updated')
    assert.equal(result.from, '2.4.1')
    assert.equal(result.to, '2.5.0')
    assert.deepEqual(errs, [])
    assert.equal(readVersion(root), '2.5.0')
    assert.match(fs.readFileSync(path.join(root, 'dist', 'cli.js'), 'utf8'), /v2\.5\.0/)
    assert.ok(fs.existsSync(path.join(root, 'dist', 'new-file.js')))
    assert.equal(fs.existsSync(path.join(root, 'dist', 'old-file.js')), false, 'stale dist files must be removed')
    assert.ok(fs.existsSync(path.join(root, 'README.md')))
    assert.equal(fs.existsSync(path.join(root, 'src')), false, 'source files are not part of the install')

    const text = out.join('\n')
    assert.match(text, /checking GitHub frierens-arm\/torrential@main/)
    assert.match(text, /downloading frierens-arm\/torrential@main \(2\.5\.0\)/)
    assert.match(text, /installing build dependencies/)
    assert.match(text, /building/)
    assert.match(text, /installing runtime dependencies/)
    assert.match(text, /torrential updated: 2\.4\.1 → 2\.5\.0/)

    assert.equal(urls.length, 2)
    assert.match(urls[1] ?? '', /codeload\.github\.com\/frierens-arm\/torrential\/tar\.gz\/refs\/heads\/main/)

    const npmCalls = calls.filter(call => call.command === 'npm')
    assert.equal(npmCalls.length, 3)
    assert.deepEqual(npmCalls[0]?.args, ['install', '--no-audit', '--no-fund'])
    assert.notEqual(npmCalls[0]?.cwd, root, 'the build happens in a temp directory')
    assert.deepEqual(npmCalls[1]?.args, ['run', 'build'])
    assert.notEqual(npmCalls[1]?.cwd, root)
    assert.deepEqual(npmCalls[2]?.args, ['install', '--omit=dev', '--no-audit', '--no-fund'])
    assert.equal(npmCalls[2]?.cwd, root)
  })

  it('skips the runtime dependency install when dependencies did not change', async (t) => {
    const root = makeInstall(t, '2.4.1', { deps: { ink: '^5.0.1' } })
    const { fetchImpl } = archiveFetch({
      raw: { name: 'torrential', version: '2.5.0' },
      archive: new Uint8Array([1, 2, 3])
    })
    const { runner, calls } = archiveRunner('2.5.0', { deps: { ink: '^5.0.1' } })

    const result = await runUpdate({
      root,
      run: runner,
      fetchImpl,
      print: () => undefined,
      printError: () => undefined
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'updated')
    const npmCalls = calls.filter(call => call.command === 'npm')
    assert.deepEqual(
      npmCalls.map(call => call.args.join(' ')),
      ['install --no-audit --no-fund', 'run build']
    )
    assert.ok(npmCalls.every(call => call.cwd !== root))
  })

  it('rebuilds an up-to-date install whose dist is missing', async (t) => {
    const root = makeInstall(t, '2.4.1', { dist: false })
    const { fetchImpl } = archiveFetch({
      raw: { name: 'torrential', version: '2.4.1' },
      archive: new Uint8Array([1, 2, 3])
    })
    const { runner, calls } = archiveRunner('2.4.1')
    const out: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      fetchImpl,
      print: line => out.push(line),
      printError: line => out.push(`ERR ${line}`)
    })

    assert.equal(result.ok, true)
    assert.equal(result.action, 'rebuilt')
    assert.ok(fs.existsSync(path.join(root, 'dist', 'cli.js')))
    assert.match(out.join('\n'), /torrential rebuilt \(2\.4\.1\)/)
    assert.equal(calls.filter(call => call.command === 'npm').length, 2)
  })

  it('reports an unreachable GitHub without running any command', async (t) => {
    const root = makeInstall(t, '2.4.1')
    const { fetchImpl } = archiveFetch({
      raw: {},
      error: new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com')
    })
    const { runner, calls } = archiveRunner('2.5.0')
    const errs: string[] = []

    const result = await runUpdate({
      root,
      run: runner,
      fetchImpl,
      print: () => undefined,
      printError: line => errs.push(line)
    })

    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /could not reach GitHub/)
    assert.match(errs.join('\n'), /update failed/)
    assert.equal(calls.length, 0)
  })

  it('rejects a bad version or a missing package.json from GitHub', async (t) => {
    const root = makeInstall(t, '2.4.1')
    const badVersion = archiveFetch({ raw: { name: 'torrential', version: 'next' } })
    const invalid = await runUpdate({
      root,
      run: archiveRunner('2.5.0').runner,
      fetchImpl: badVersion.fetchImpl,
      print: () => undefined,
      printError: () => undefined
    })
    assert.equal(invalid.ok, false)
    assert.match(invalid.error ?? '', /invalid version/)

    const httpError = archiveFetch({ raw: {}, rawStatus: 404 })
    const notFound = await runUpdate({
      root,
      run: archiveRunner('2.5.0').runner,
      fetchImpl: httpError.fetchImpl,
      print: () => undefined,
      printError: () => undefined
    })
    assert.equal(notFound.ok, false)
    assert.match(notFound.error ?? '', /HTTP 404/)

    const noPkg = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-update-empty-'))
    t.after(() => fs.rmSync(noPkg, { recursive: true, force: true }))
    const missing = await runUpdate({
      root: noPkg,
      run: archiveRunner('2.5.0').runner,
      fetchImpl: archiveFetch({ raw: { version: '2.5.0' } }).fetchImpl,
      print: () => undefined,
      printError: () => undefined
    })
    assert.equal(missing.ok, false)
    assert.match(missing.error ?? '', /no package\.json/)
  })
})
