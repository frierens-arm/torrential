import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildDirectPlayerLaunch,
  buildPlayerLaunch,
  detectInstalledPlayers,
  findOnPath,
  hasMpvSkipScript,
  resolveLaunchChain,
  killPlayer
} from '../src/utils/players.js'
import type { DirectPlaybackSpec } from '../src/utils/direct.js'
import type { InstalledPlayer } from '../src/utils/players.js'

const URL = 'http://127.0.0.1:8000/webtorrent/abc/episode.mkv'

const mpv: InstalledPlayer = { name: 'mpv', command: '/usr/bin/mpv', how: 'PATH' }
const vlc: InstalledPlayer = { name: 'vlc', command: '/usr/bin/vlc', how: 'PATH' }
const iina: InstalledPlayer = {
  name: 'iina',
  command: '/Applications/IINA.app/Contents/MacOS/iina-cli',
  how: 'standard-location'
}
const custom: InstalledPlayer = { name: 'myplayer', command: '/opt/bin/myplayer', how: 'custom' }

describe('buildPlayerLaunch', () => {
  it('gives mpv buffering defaults when the user configured no flags', () => {
    const launch = buildPlayerLaunch(mpv, URL, [])
    assert.equal(launch.name, 'mpv')
    assert.equal(launch.args[0], URL)
    assert.ok(launch.args.includes('--cache-secs=90'))
    assert.equal(launch.detached, false)
  })

  it('never overrides explicit player_flags with the injected defaults', () => {
    const launch = buildPlayerLaunch(mpv, URL, ['--no-audio'])
    assert.deepEqual(launch.args, [URL, '--no-audio'])
  })

  it('appends --play-and-exit for VLC after the user flags', () => {
    const launch = buildPlayerLaunch(vlc, URL, ['--fullscreen'])
    assert.equal(launch.name, 'VLC')
    assert.deepEqual(launch.args, [URL, '--fullscreen', '--play-and-exit'])
  })

  it('does not repeat --play-and-exit when the user already passed it', () => {
    const launch = buildPlayerLaunch(vlc, URL, ['--play-and-exit'])
    assert.deepEqual(launch.args, [URL, '--play-and-exit'])
  })

  it('passes the URL positionally for iina-cli', () => {
    const launch = buildPlayerLaunch(iina, URL, [])
    assert.deepEqual(launch.args, ['--no-stdin', '--keep-running', URL])
    assert.equal(launch.name, 'IINA')
  })

  it('treats a custom binary as a plain url + flags command', () => {
    const launch = buildPlayerLaunch(custom, URL, ['-fs'])
    assert.deepEqual(launch.args, [URL, '-fs'])
    assert.equal(launch.name, 'myplayer')
  })
})

const directSpec: DirectPlaybackSpec = {
  url: 'https://cdn.example/master.m3u8',
  referer: 'https://megaplay.buzz/',
  title: 'Frieren: Beyond Journey’s End S01E01',
  subtitleUrl: 'https://subs.example/eng.vtt',
  intro: { start: 0, end: 89 },
  outro: { start: 1460, end: 1549 }
}

describe('buildDirectPlayerLaunch', () => {
  it('passes referer, hls demuxer, subtitle, title and skip times to mpv', () => {
    const launch = buildDirectPlayerLaunch(mpv, directSpec, [])
    assert.equal(launch.name, 'mpv')
    assert.ok(launch.args.includes('--referrer=https://megaplay.buzz/'))
    assert.ok(launch.args.includes('--http-header-fields=Referer: https://megaplay.buzz/'))
    assert.ok(launch.args.includes('--demuxer-lavf-format=hls'))
    assert.ok(launch.args.includes('--sub-file=https://subs.example/eng.vtt'))
    assert.ok(launch.args.includes('--force-media-title=Frieren: Beyond Journey’s End S01E01'))
    assert.ok(
      launch.args.includes('--script-opts=skip-op_start=0,skip-op_end=89,skip-ed_start=1460,skip-ed_end=1549')
    )
    assert.ok(launch.args.includes('--cache-secs=90'))
    assert.ok(launch.args.includes('https://cdn.example/master.m3u8'))
  })

  it('keeps explicit player_flags instead of the mpv defaults', () => {
    const launch = buildDirectPlayerLaunch(mpv, { url: directSpec.url, title: 'Show S01E01' }, ['--no-audio'])
    assert.ok(launch.args.includes('--no-audio'))
    assert.ok(!launch.args.includes('--cache-secs=90'))
    assert.ok(!launch.args.some(a => a.startsWith('--script-opts=')))
    assert.ok(!launch.args.some(a => a.startsWith('--referrer=')))
  })

  it('forwards direct flags to IINA through --mpv-*', () => {
    const launch = buildDirectPlayerLaunch(iina, directSpec, [], 90)
    assert.equal(launch.name, 'IINA')
    assert.deepEqual(launch.args.slice(0, 3), [
      '--mpv-start=90',
      '--mpv-referrer=https://megaplay.buzz/',
      '--mpv-http-header-fields=Referer: https://megaplay.buzz/'
    ])
    assert.ok(launch.args.includes('--mpv-demuxer-lavf-format=hls'))
    assert.ok(launch.args.includes('--mpv-sub-file=https://subs.example/eng.vtt'))
    assert.ok(launch.args.includes('--mpv-force-media-title=Frieren: Beyond Journey’s End S01E01'))
    assert.ok(launch.args.includes('--no-stdin'))
    assert.ok(launch.args.includes('https://cdn.example/master.m3u8'))
  })

  it('passes the referer and subtitle to VLC', () => {
    const launch = buildDirectPlayerLaunch(vlc, directSpec, [])
    assert.equal(launch.name, 'VLC')
    assert.ok(launch.args.includes('--http-referrer=https://megaplay.buzz/'))
    assert.ok(launch.args.includes('--sub-file=https://subs.example/eng.vtt'))
    assert.ok(launch.args.includes('--play-and-exit'))
    assert.ok(launch.args.includes('https://cdn.example/master.m3u8'))
  })
})

describe('hasMpvSkipScript', () => {
  it('detects a skip script in the scripts directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-mpv-'))
    assert.equal(hasMpvSkipScript([path.join(dir, 'missing')]), false)
    assert.equal(hasMpvSkipScript([dir]), false)
    fs.writeFileSync(path.join(dir, 'other.lua'), '')
    assert.equal(hasMpvSkipScript([dir]), false)
    fs.writeFileSync(path.join(dir, 'skip-intro.lua'), '')
    assert.equal(hasMpvSkipScript([dir]), true)
  })
})

describe('detectInstalledPlayers', () => {
  it('lists each player once, even when PATH holds an app-bundle symlink', () => {
    const names = detectInstalledPlayers().map(p => p.name)
    assert.equal(names.length, new Set(names).size, `duplicate players: ${names.join(', ')}`)
  })
})

describe('buildPlayerLaunch resume offset (mirror switchback)', () => {
  it('seeks mpv with --start', () => {
    const launch = buildPlayerLaunch(mpv, URL, [], 754.9)
    assert.equal(launch.args[0], '--start=754')
    assert.equal(launch.args[1], URL)
    assert.equal(launch.startSecs, 754)
  })

  it('seeks VLC with --start-time', () => {
    const launch = buildPlayerLaunch(vlc, URL, [], 90)
    assert.ok(launch.args.includes('--start-time=90'))
    assert.ok(launch.args.includes('--play-and-exit'))
  })

  it('forwards --mpv-start through iina-cli', () => {
    const launch = buildPlayerLaunch(iina, URL, [], 90)
    assert.deepEqual(launch.args, ['--mpv-start=90', '--no-stdin', '--keep-running', URL])
  })

  it('never guesses a flag for a custom binary', () => {
    const launch = buildPlayerLaunch(custom, URL, ['-fs'], 90)
    assert.deepEqual(launch.args, [URL, '-fs'])
    assert.equal(launch.startSecs, null)
  })

  it('ignores zero, negative and null offsets', () => {
    for (const value of [0, -5, null]) {
      assert.equal(buildPlayerLaunch(mpv, URL, [], value).startSecs, null)
    }
  })
})

describe('resolveLaunchChain', () => {
  it('reports a configured binary that does not exist', () => {
    const { chain, note } = resolveLaunchChain('/nonexistent/torrential-player', [], URL, [])
    assert.deepEqual(chain, [])
    assert.match(note ?? '', /does not exist/)
  })

  it('reports a configured player that is not installed', () => {
    const { chain, note } = resolveLaunchChain('definitely-not-installed', [], URL, [])
    assert.deepEqual(chain, [])
    assert.match(note ?? '', /not installed/)
  })
})

describe('findOnPath', () => {
  const savedPath = process.env.PATH
  after(() => {
    process.env.PATH = savedPath
  })

  it('finds an executable on PATH and ignores unknown names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-path-'))
    const name = process.platform === 'win32' ? 'torrential-tool.exe' : 'torrential-tool'
    const file = path.join(dir, name)
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n')
    fs.chmodSync(file, 0o755)
    process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ''}`
    assert.equal(findOnPath('torrential-tool'), file)
    assert.equal(findOnPath('torrential-tool-missing'), null)
  })

  it('refuses a path-shaped argument that is not executable', () => {
    assert.equal(findOnPath('/nope/definitely/missing'), null)
  })
})

describe('killPlayer', () => {
  it('resolves immediately for a player that already exited', async () => {
    await assert.doesNotReject(killPlayer(null))
  })
})
