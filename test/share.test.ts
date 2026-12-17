import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import vm from 'node:vm'
import {
  REMOTE_LEAD_MS,
  TurboServer,
  browserPlayable,
  leadPlayhead,
  remotePathAllowed,
  renderPhonePage,
  renderShareRefusal
} from '../src/engine/turbo-server.js'
import type { TurboFile, TurboTorrent } from '../src/engine/turbo-server.js'

const BODY = Buffer.from('0123456789abcdefghij')
const TOKEN = 'abcd2345'

function fakeFile(): TurboFile {
  return {
    name: 'episode.mkv',
    path: 'Show/episode.mkv',
    length: BODY.length,
    async *[Symbol.asyncIterator](opts?: { start?: number; end?: number }) {
      const start = Math.max(0, opts?.start ?? 0)
      const end = Math.min(BODY.length - 1, opts?.end ?? BODY.length - 1)
      yield BODY.subarray(start, end + 1)
    }
  }
}

function fakeTorrent(file: TurboFile): TurboTorrent {
  return {
    infoHash: 'a'.repeat(40),
    name: 'Show',
    pieceLength: 0,
    length: BODY.length,
    downloadSpeed: 0,
    numPeers: 0,
    pieces: [],
    files: [file],
    bitfield: null,
    select() {},
    deselect() {},
    critical() {}
  }
}

interface Fetched {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

function request(
  port: number,
  pathname: string,
  init: { method?: string; headers?: Record<string, string> } = {}
): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: init.method ?? 'GET', headers: init.headers },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk as Buffer))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('remotePathAllowed', () => {
  it('always allows the local machine', () => {
    assert.equal(remotePathAllowed('/', null, '127.0.0.1'), true)
    assert.equal(remotePathAllowed('/webtorrent/abc/file.mkv', null, '::1'), true)
  })

  it('refuses every route from the LAN while sharing is off', () => {
    assert.equal(remotePathAllowed('/', null, '192.168.1.50'), false)
    assert.equal(remotePathAllowed(`/p/${TOKEN}`, null, '192.168.1.50'), false)
  })

  it('opens only the tokenized page and its media route to the LAN', () => {
    assert.equal(remotePathAllowed(`/p/${TOKEN}`, TOKEN, '192.168.1.50'), true)
    assert.equal(remotePathAllowed(`/p/${TOKEN}/`, TOKEN, '192.168.1.50'), true)
    assert.equal(remotePathAllowed(`/p/${TOKEN}/media.mkv`, TOKEN, '::ffff:192.168.1.50'), true)
    assert.equal(remotePathAllowed('/', TOKEN, '192.168.1.50'), false)
    assert.equal(remotePathAllowed('/stream.mkv', TOKEN, '192.168.1.50'), false)
    assert.equal(remotePathAllowed(`/webtorrent/${'a'.repeat(40)}/file.mkv`, TOKEN, '192.168.1.50'), false)
    assert.equal(remotePathAllowed('/p/othertoken', TOKEN, '192.168.1.50'), false)
  })
})

describe('leadPlayhead', () => {
  const now = 1_000_000

  it('follows the phone when a quieter connection sits behind it', () => {
    // The failure this fixes: a paused range request at 0.8 MB holding the
    // read-ahead while the phone reads at 102 MB.
    assert.equal(
      leadPlayhead(851968, { position: 107216896, lastActivity: now - 500 }, now),
      107216896
    )
  })

  it('ignores a phone that has gone quiet', () => {
    assert.equal(
      leadPlayhead(851968, { position: 107216896, lastActivity: now - REMOTE_LEAD_MS - 1 }, now),
      851968
    )
  })

  it('does not jump to a reader that is behind', () => {
    assert.equal(leadPlayhead(107216896, { position: 851968, lastActivity: now }, now), 107216896)
  })

  it('uses the phone when there is no qualifying connection', () => {
    assert.equal(leadPlayhead(null, { position: 42, lastActivity: now }, now), 42)
    assert.equal(leadPlayhead(null, { position: null, lastActivity: null }, now), null)
    assert.equal(leadPlayhead(null, { position: 42, lastActivity: null }, now), null)
  })
})

describe('renderPhonePage', () => {
  it('autoplays a container a mobile browser can decode', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    assert.match(html, /<video[^>]*autoplay/)
    assert.doesNotMatch(html, /Try in this browser/)
  })

  it('leads with the player hand-off instead of a black video for MKV', () => {
    const html = renderPhonePage({
      fileName: 'episode.mkv',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mkv'
    })
    const videoTag = /<video[^>]*>/.exec(html)?.[0] ?? ''
    assert.match(videoTag, /\bhidden\b/)
    assert.doesNotMatch(videoTag, /autoplay/)
    assert.match(html, /Try in this browser/)
    assert.match(html, /VLC/)
    assert.match(html, /playsinline/)
  })

  it('builds the glass from layers, so losing the lens keeps the frost', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    const before = /\.pane::before\{[^}]*\}/.exec(html)?.[0] ?? ''
    const after = /\n\.pane::after\{[^}]*\}/.exec(html)?.[0] ?? ''
    // Easy path for engines that cannot reference an SVG filter here.
    assert.match(before, /backdrop-filter:blur\(/)
    // The lens must run before the blur: bending an already-smooth backdrop is
    // invisible, which is how the first version shipped as a flat block.
    assert.match(before, /backdrop-filter:url\(#lens\) blur\(8px\)/)
    assert.match(html, /scale="46"/)
    // The sheen layer carries no backdrop filter of its own.
    assert.doesNotMatch(after, /backdrop-filter/)
    assert.match(html, /feDisplacementMap/)
    assert.match(before, /rgba\(255,255,255,\.20\)/)
    // A backdrop root would make the frost sample an empty layer.
    assert.doesNotMatch(before + after, /isolation|backdrop-root/)
    assert.doesNotMatch(/\.pane\{[^}]*\}/.exec(html)?.[0] ?? '', /isolation|transform/)
    assert.match(html, /prefers-reduced-transparency/)
  })

  it('draws the panes with rust-glass optics when WebGL is available', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    // WebGL takes over from the CSS/SVG layers only on the live page.
    assert.match(html, /id="glass"/)
    assert.match(html, /getContext\('webgl'/)
    assert.match(html, /body\.classList\.add\('liquid'\)/)
    // Material presets carried across from rust-glass: regular bars, clear
    // controls over video, thick sheets.
    assert.match(html, /regular: \{refraction:\d+/)
    assert.match(html, /MAT\.clear = Object\.assign/)
    assert.match(html, /data-glass="regular"/)
    assert.match(html, /data-glass="clear"/)
    assert.match(html, /data-glass="thick"/)
    // The shader models the material: squircle SDF, bevel lens, dispersion,
    // adaptive light/dark glass, rim light and press glow.
    assert.match(html, /sdSquircle/)
    assert.match(html, /float lens\(float depth/)
    assert.match(html, /float dispersion=/)
    assert.match(html, /uGlow/)
    assert.match(html, /classList\.toggle\('is-light'/)
    // Every uniform JS looks up is declared in the shader and the vertex
    // attribute is wired, so a dead port cannot silently fall back to CSS.
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? ''
    const declared = new Set([...script.matchAll(/uniform\s+\w+\s+(\w+);/g)].map(m => m[1]))
    const names = /var names = \[([^\]]+)\];/.exec(script)?.[1] ?? ''
    const wanted = [...names.matchAll(/'([^']+)'/g)].map(m => m[1])
    assert.ok(wanted.length >= 10)
    for (const name of wanted) assert.ok(declared.has(name), `uniform ${name} is declared`)
    assert.match(script, /attribute vec2 aPos;/)
    assert.match(script, /getAttribLocation\(prog, 'aPos'\)/)
    // Tuning guards: the glass stays clear (low blur) and transparent (wide
    // dark range), not drift back to a frosted dark slab.
    const mat = (name: string) => {
      const re = name === 'regular'
        ? /regular: \{([^}]+)\}/
        : new RegExp(`MAT\\.${name} = Object\\.assign\\(\\{\\}, MAT\\.regular, \\{([^}]+)\\}`)
      return re.exec(script)?.[1] ?? ''
    }
    const limits: [string, number, number][] = [['regular', 1.5, 0.7], ['clear', 0.5, 0.9], ['thick', 3.5, 0.58]]
    for (const [name, maxBlur, minDarkTop] of limits) {
      const body = mat(name)
      const blur = Number(/blur:([\d.]+)/.exec(body)?.[1])
      const darkRange = /dark_range:\[([\d.]+),([\d.]+)\]/.exec(body)
      assert.ok(Number.isFinite(blur) && blur <= maxBlur, `${name} blur is low (${blur})`)
      assert.ok(darkRange && Number(darkRange[2]) >= minDarkTop, `${name} glass lets the film through`)
    }
    // No frames are drawn while the chrome is hidden, or when the device asks
    // for reduced transparency (the CSS glass stays in charge there).
    assert.match(html, /!video\.paused && !stage\.classList\.contains\('is-idle'\)/)
    assert.match(html, /prefers-reduced-transparency/)
  })

  it('is a player first: its own chrome, which gets out of the way', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    const videoTag = /<video[^>]*>/.exec(html)?.[0] ?? ''
    assert.doesNotMatch(videoTag, /\bcontrols\b/)
    assert.match(html, /id="track"/)
    assert.match(html, /id="play"/)
    assert.match(html, /id="full"/)
    // The bars fade out during playback instead of sitting on the film, which
    // is also what keeps the backdrop filter off the GPU while it plays.
    assert.match(html, /\.is-idle #dock\{transform:translateY/)
    assert.match(html, /2600/)
  })

  it('stays one self-contained document', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    assert.doesNotMatch(html, /<link\b|<img\b|@import|@font-face/)
    assert.doesNotMatch(html, /(?:src|href)=["']https?:/)
    // A budget, not a target: the page carries its rust-glass WebGL shader,
    // the up-next card and the CSS fallback, which is still cheaper to send
    // than one poster image. This only catches accidental bloat — a base64
    // asset or framework in a LAN-only document.
    assert.ok(Buffer.byteLength(html) < 70_000, `page is ${Buffer.byteLength(html)} bytes`)
  })

  it('carries the small player details, not just a play button', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    // Double tap either side of the film skips ten seconds, and says so.
    assert.match(html, /id="toast"/)
    assert.match(html, /jump\(event\.clientX/)
    // A reload resumes in memory instead of rewinding.
    assert.match(html, /var resumeAt = 0/)
    assert.match(html, /resumeAt = isFinite/)
    // …and still stores nothing on the phone.
    assert.doesNotMatch(html, /localStorage|sessionStorage|indexedDB/)
    // No double-tap zoom or accidental text selection to fight.
    assert.match(html, /touch-action:manipulation/)
    assert.match(html, /prefers-reduced-motion/)
    // The screen stays awake after a notification took the tab away.
    assert.match(html, /visibilitychange/)
    // The controls return when the film ends, ready to replay.
    assert.match(html, /finished — tap play to watch again/)
    // A thin buffer reads as a warning, which is what the phone can act on.
    assert.match(html, /ahead < 4\)/)
  })

  it('waits for a cushion before starting, unless it is a live remux', () => {
    const mp4 = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    assert.match(mp4, /var CUSHION = 6/)
    assert.match(mp4, /var LIVE = false/)
    assert.match(mp4, /cushionReady/)
    // Capped, so a thin swarm still starts instead of buffering forever.
    assert.match(mp4, /12000/)

    const remux = renderPhonePage({
      fileName: 'episode.mkv',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mkv',
      livePath: '/p/abcd2345/live.mp4'
    })
    assert.match(remux, /var LIVE = true/)
  })

  it('emits one consistent document, with every element the script touches', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    const count = (text: string, ch: string) => text.split(ch).length - 1
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? ''
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? ''
    assert.equal(count(style, '{'), count(style, '}'), 'unbalanced CSS')
    assert.equal(count(script, '{'), count(script, '}'), 'unbalanced script')
    // The script lives inside a template literal, where a stray escape can
    // break it. A page whose script does not parse silently loses every
    // control, so parse it before shipping.
    assert.doesNotThrow(() => new vm.Script(script), 'the page script must parse')
    const ids = [...html.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1])
    assert.ok(ids.length > 10)
    for (const id of ids) {
      // #try exists only for containers the browser may refuse to decode.
      if (id === 'try') continue
      assert.match(html, new RegExp(`id="${id}"`), `the script wants #${id}`)
    }
  })

  it('classifies containers by extension', () => {
    assert.equal(browserPlayable('episode.mp4'), true)
    assert.equal(browserPlayable('EPISODE.WEBM'), true)
    assert.equal(browserPlayable('episode.mkv'), false)
    assert.equal(browserPlayable('episode.avi'), false)
    assert.equal(browserPlayable('no-extension'), false)
  })

  it('starts fetching immediately for a container browsers can play', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4'
    })
    assert.match(html, /<video[^>]+src="\/p\/abcd2345\/media\.mp4"/)
    assert.match(html, /Reload stream/)
    assert.match(html, /id="state"/)
  })

  it('plays a live remux for a container the phone cannot demux', () => {
    const html = renderPhonePage({
      fileName: 'episode.mkv',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mkv',
      livePath: '/p/abcd2345/live.mp4'
    })
    const videoTag = /<video[^>]*>/.exec(html)?.[0] ?? ''
    assert.match(videoTag, /src="\/p\/abcd2345\/live\.mp4"/)
    assert.doesNotMatch(videoTag, /\bhidden\b/)
    assert.match(videoTag, /autoplay/)
    // The copy/VLC paths keep pointing at the original file: VLC wants the MKV.
    assert.match(html, /\/p\/abcd2345\/media\.mkv/)
    assert.match(html, /Seeking is not available/)
  })

  it('never remuxes a container that already plays', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4',
      livePath: '/p/abcd2345/live.mp4'
    })
    assert.match(/<video[^>]*>/.exec(html)?.[0] ?? '', /src="\/p\/abcd2345\/media\.mp4"/)
    assert.doesNotMatch(html, /Remuxed live/)
  })

  it('reports its clock back and starts at the mirrored offset', () => {
    const html = renderPhonePage({
      fileName: 'episode.mp4',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mp4',
      tickPath: '/p/abcd2345/tick',
      startAtSecs: 754
    })
    assert.match(html, /\/p\/abcd2345\/tick/)
    assert.match(html, /var START = 754/)
    assert.match(html, /loadedmetadata/)
    // A retry's captured position wins over the mirrored offset.
    assert.match(html, /resumeAt \|\| \(START > 0 \? START : 0\)/)
    assert.match(html, /video\.currentTime = target/)
  })

  it('never fetches a container the phone cannot decode', () => {
    const html = renderPhonePage({
      fileName: 'episode.mkv',
      fileSize: 1_000,
      mediaPath: '/p/abcd2345/media.mkv'
    })
    const videoTag = /<video[^>]*>/.exec(html)?.[0] ?? ''
    // A hidden <video> still transfers: the src is attached on demand only.
    assert.doesNotMatch(videoTag, /src=/)
    // …while the copy/VLC paths still know the media URL.
    assert.match(html, /\/p\/abcd2345\/media\.mkv/)
    assert.match(html, /HEVC and XviD/)
  })

  it('never offers the media as a download, on any container', () => {
    for (const fileName of ['a.mp4', 'a.mkv', 'a.avi']) {
      const html = renderPhonePage({ fileName, fileSize: 1_000, mediaPath: '/p/t/media' })
      assert.doesNotMatch(html, /download/i)
      assert.match(html, /Nothing is saved on this phone/)
    }
  })
})

describe('TurboServer phone share', () => {
  const file = fakeFile()
  const torrent = fakeTorrent(file)
  const server = new TurboServer({ port: 0 })
  let port = 0

  after(async () => {
    await server.close()
  })

  it('binds and starts with sharing off', async () => {
    port = await server.listen(0)
    assert.ok(port > 0)
    server.attach(torrent, file)
    assert.equal(server.sharePageUrl, null)
    const res = await request(port, `/p/${TOKEN}`)
    assert.equal(res.status, 404)
  })

  it('serves a mobile page that streams the attached file', async () => {
    const url = server.enableSharing('127.0.0.1', TOKEN)
    assert.equal(url, `http://127.0.0.1:${port}/p/${TOKEN}`)

    const res = await request(port, `/p/${TOKEN}`)
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'] ?? '', /text\/html/)
    assert.match(res.body, new RegExp(`/p/${TOKEN}/media\\.mkv`))
    assert.match(res.body, /playsinline/)
    assert.match(res.body, /vlc-x-callback:\/\//)
    assert.match(res.body, /Nothing is saved on this phone/)
    // Streaming only: the page must never offer the media as a download.
    assert.equal(res.headers['content-disposition'], undefined)
    assert.doesNotMatch(res.body, /download/)
  })

  it('honours Range requests on the tokenized media route', async () => {
    const res = await request(port, `/p/${TOKEN}/media.mkv`, { headers: { Range: 'bytes=0-3' } })
    assert.equal(res.status, 206)
    assert.equal(res.headers['content-range'], `bytes 0-3/${BODY.length}`)
    assert.equal(res.body, '0123')
  })

  it('does not count a loopback reader as a phone', () => {
    // Connection records are created per served request; the ones above came
    // from 127.0.0.1, so neither phone signal may fire.
    const snapshot = server.getSnapshot()
    assert.equal(snapshot.remoteConnections, 0)
    assert.equal(snapshot.remoteSeen, false)
    assert.equal(snapshot.remotePlayheadByte, null)
    assert.equal(snapshot.remoteLastReadAt, null)
  })

  it('answers HEAD without a body', async () => {
    const res = await request(port, `/p/${TOKEN}`, { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(res.body, '')
  })

  it('tells a LAN peer that it reached the server, not that the network failed', () => {
    // A phone cannot tell an empty 404 from "nothing is listening"; the page
    // it gets back is the proof the request arrived at all.
    const html = renderShareRefusal()
    assert.match(html, /This page loaded from your computer/)
    assert.match(html, /press <b>l<\/b>/)
    // It is reachable from the LAN, so it must not leak the share or the file.
    assert.doesNotMatch(html, new RegExp(TOKEN), 'must never echo the share token')
    assert.doesNotMatch(html, /episode|magnet/i)
  })

  it('404s an unknown token and any non-share route', async () => {
    assert.equal((await request(port, '/p/nosuchtoken')).status, 404)
    assert.equal((await request(port, '/')).status, 200) // local listing still works
    assert.equal((await request(port, `/p/${TOKEN}/secret.txt`)).status, 404)
  })

  it('records the playback clock the phone reports', async () => {
    assert.equal(server.getSnapshot().remotePositionSecs, null)

    const res = await request(port, `/p/${TOKEN}/tick?p=754.5&d=2700&s=1`)
    assert.equal(res.status, 204)

    const snap = server.getSnapshot()
    assert.equal(snap.remotePositionSecs, 754.5)
    assert.equal(snap.remoteDurationSecs, 2700)
    assert.equal(snap.remotePaused, false)

    // A malformed beacon must never clobber a good one.
    await request(port, `/p/${TOKEN}/tick?p=-3&d=0&s=1`)
    assert.equal(server.getSnapshot().remotePositionSecs, 754.5)
  })

  it('keeps the beacon off the wire when sharing is off', async () => {
    server.disableSharing()
    assert.equal((await request(port, `/p/${TOKEN}/tick?p=10`)).status, 404)
    server.enableSharing('127.0.0.1', TOKEN)
  })

  it('revokes the page when sharing is disabled', async () => {
    server.disableSharing()
    assert.equal(server.sharePageUrl, null)
    assert.equal((await request(port, `/p/${TOKEN}`)).status, 404)
  })
})

describe('TurboServer live remux', () => {
  const file = fakeFile()
  const torrent = fakeTorrent(file)

  it('offers no live route without a remux plan', async () => {
    const server = new TurboServer({ port: 0 })
    try {
      const port = await server.listen(0)
      server.attach(torrent, file)
      server.enableSharing('127.0.0.1', TOKEN)
      assert.equal(server.shareLivePath, null)
      assert.equal((await request(port, `/p/${TOKEN}/live.mp4`)).status, 503)
    } finally {
      await server.close()
    }
  })

  it('pipes the spawner output to the phone as video/mp4', async () => {
    const server = new TurboServer({ port: 0 })
    try {
      const port = await server.listen(0)
      server.attach(torrent, file)
      // A stand-in for ffmpeg: proves the plumbing without requiring it in CI.
      server.enableSharing('127.0.0.1', TOKEN, {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("FAKEMP4")']
      })
      assert.equal(server.shareLivePath, `/p/${TOKEN}/live.mp4`)

      const res = await request(port, `/p/${TOKEN}/live.mp4`)
      assert.equal(res.status, 200)
      assert.equal(res.headers['content-type'], 'video/mp4')
      assert.equal(res.headers['accept-ranges'], 'none')
      assert.equal(res.headers['content-length'], undefined)
      assert.equal(res.body, 'FAKEMP4')
    } finally {
      await server.close()
    }
  })
})

describe('TurboServer LAN upgrade', () => {
  const file = fakeFile()
  const torrent = fakeTorrent(file)

  it('re-binds a loopback-only socket when a share needs the LAN', async () => {
    // Forced loopback is what an IPv6-less machine gets from the default bind
    // order; sharing must recover without a restart.
    const server = new TurboServer({ port: 0, bindHosts: ['127.0.0.1'] })
    try {
      await server.listen(0)
      server.attach(torrent, file)
      assert.equal(server.lanCapable, false)

      assert.equal(await server.prepareLan(), true)
      assert.equal(server.lanCapable, true)

      // The listener is rebuilt, so the page has to answer on the new socket
      // — and the token issued afterwards still gates it.
      server.enableSharing('127.0.0.1', TOKEN)
      const res = await request(server.runningPort, `/p/${TOKEN}`)
      assert.equal(res.status, 200)
      assert.notEqual(server.runningPort, 0)
    } finally {
      await server.close()
    }
  })

  it('is a no-op on an already LAN-capable socket', async () => {
    const server = new TurboServer({ port: 0, preferLan: true })
    try {
      await server.listen(0)
      server.attach(torrent, file)
      const before = server.runningPort
      assert.equal(await server.prepareLan(), true)
      assert.equal(server.runningPort, before)
    } finally {
      await server.close()
    }
  })
})
