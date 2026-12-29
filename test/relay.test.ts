import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import {
  StreamRelay,
  candidateNeedsRelay,
  headersToRecord,
  looksLikePlaylist,
  rewritePlaylist
} from '../src/streams/relay.js'
import {
  listStreamSources,
  registerStreamSource,
  resolveStreamLane
} from '../src/streams/registry.js'
import type {
  Lane,
  StreamCandidate,
  StreamHeaders,
  StreamResolveInput,
  StreamSource,
  TitleId
} from '../src/types.js'

const REFERER = 'https://megaplay.buzz/'
const UA = 'torrential-relay-test/1.0'
const COOKIE = 'session=relay-test-cookie'
const MEDIA = Buffer.from(Array.from({ length: 64 }, (_, i) => i))
const VTT = 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello keys.example/key.bin\n'

interface FakeUpstream {
  server: http.Server
  port: number
  base: string
  close(): Promise<void>
}

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null
      resolve(addr ? addr.port : 0)
    })
  })
}

function closeUpstream(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })
}

/** Second origin: audio rendition, key and subtitle VTT. Referer required. */
async function startOtherUpstream(): Promise<FakeUpstream> {
  const server = http.createServer((req, res) => {
    if (req.headers.referer !== REFERER) {
      res.writeHead(403, { 'content-type': 'text/plain', 'content-length': '9' })
      res.end('forbidden')
      return
    }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/audio/ja.m3u8') {
      const body = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nja-0.aac\n#EXT-X-ENDLIST\n'
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(body)
      return
    }
    if (path === '/audio/ja-0.aac') {
      res.writeHead(200, { 'content-type': 'audio/aac', 'content-length': '5' })
      res.end('AUDIO')
      return
    }
    if (path === '/key.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '6' })
      res.end('KEYKEY')
      return
    }
    if (path === '/subs/en.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt', 'content-length': String(Buffer.byteLength(VTT)) })
      res.end(VTT)
      return
    }
    res.writeHead(404, { 'content-length': '0' })
    res.end()
  })
  const port = await listenOnLoopback(server)
  return { server, port, base: `http://127.0.0.1:${port}`, close: () => closeUpstream(server) }
}

/** Main fake CDN: master/variant playlists, segments, MP4 with Range, strict route. */
async function startMainUpstream(otherBase: string): Promise<FakeUpstream> {
  let base = ''
  const server = http.createServer((req, res) => {
    if (req.headers.referer !== REFERER) {
      res.writeHead(403, { 'content-type': 'text/plain', 'content-length': '9' })
      res.end('forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname

    if (path === '/strict') {
      const ok =
        req.headers.cookie === COOKIE &&
        req.headers['user-agent'] === UA &&
        req.headers.referer === REFERER
      res.writeHead(ok ? 200 : 403, { 'content-type': 'text/plain', 'content-length': ok ? '9' : '9' })
      res.end(ok ? 'strict-ok' : 'forbidden')
      return
    }

    if (path === '/redirect') {
      res.writeHead(302, { location: '/master.m3u8' })
      res.end()
      return
    }

    if (path === '/master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="${otherBase}/audio/ja.m3u8"`,
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="${otherBase}/subs/en.vtt"`,
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
        '1080p/index.m3u8?token=abc',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
        `${base}/abs/720p.m3u8`,
        '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframes/index.m3u8"',
        ''
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(body)
      return
    }

    if (path === '/1080p/index.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MAP:URI="init.mp4"',
        `#EXT-X-KEY:METHOD=AES-128,URI="${otherBase}/key.bin",IV=0x00000000000000000000000000000001`,
        '#EXTINF:6.0,',
        'seg-0.ts?n=0',
        '#EXTINF:6.0,',
        `${base}/1080p/seg-1.ts`,
        '#EXT-X-ENDLIST',
        ''
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(body)
      return
    }

    if (path === '/iframes/index.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end('#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframe-0.ts"\n')
      return
    }

    if (path === '/abs/720p.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg.ts\n#EXT-X-ENDLIST\n')
      return
    }

    if (path === '/1080p/init.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '4' })
      res.end('INIT')
      return
    }

    if (path === '/1080p/seg-0.ts') {
      // strict headers on the segment request prove header injection on follow-ups
      const ok =
        req.headers.cookie === COOKIE &&
        req.headers['user-agent'] === UA &&
        req.headers.referer === REFERER
      if (!ok) {
        res.writeHead(403, { 'content-length': '0' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': '4' })
      res.end('SEG0')
      return
    }

    if (path === '/1080p/seg-1.ts' || path === '/abs/seg.ts' || path === '/iframes/iframe-0.ts') {
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': '4' })
      res.end('SEG1')
      return
    }

    if (path === '/movie.mp4') {
      const total = MEDIA.length
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(total),
          'accept-ranges': 'bytes'
        })
        res.end()
        return
      }
      const range = req.headers.range
      if (typeof range === 'string') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range)
        if (match) {
          const start = Number(match[1])
          const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
          if (start >= total || end < start) {
            res.writeHead(416, { 'content-range': `bytes */${total}`, 'content-length': '0' })
            res.end()
            return
          }
          const chunk = MEDIA.subarray(start, end + 1)
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'content-length': String(chunk.length),
            'content-range': `bytes ${start}-${end}/${total}`,
            'accept-ranges': 'bytes'
          })
          res.end(chunk)
          return
        }
      }
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(total),
        'accept-ranges': 'bytes'
      })
      res.end(MEDIA)
      return
    }

    res.writeHead(404, { 'content-length': '0' })
    res.end()
  })
  const port = await listenOnLoopback(server)
  base = `http://127.0.0.1:${port}`
  return { server, port, base, close: () => closeUpstream(server) }
}

interface Proxied {
  relay: StreamRelay
  session: NonNullable<ReturnType<StreamRelay['createSession']>>
}

describe('relay helpers', () => {
  it('maps stream headers to HTTP request headers', () => {
    assert.deepEqual(headersToRecord(undefined), {})
    assert.deepEqual(headersToRecord({ referer: '  ', cookie: '' }), {})
    const mapped: Record<string, string> = headersToRecord({
      referer: ' https://a.example/page ',
      userAgent: UA,
      cookie: COOKIE
    })
    assert.deepEqual(mapped, {
      referer: 'https://a.example/page',
      'user-agent': UA,
      cookie: COOKIE
    })
  })

  it('flags candidates that need the relay', () => {
    assert.equal(candidateNeedsRelay({}), false)
    assert.equal(candidateNeedsRelay({ headers: {} }), false)
    assert.equal(candidateNeedsRelay({ headers: { referer: '   ' } }), false)
    assert.equal(candidateNeedsRelay({ headers: { referer: REFERER } }), true)
    assert.equal(candidateNeedsRelay({ headers: { cookie: COOKIE } }), true)
    assert.equal(candidateNeedsRelay({ headers: { userAgent: UA } }), true)
  })

  it('detects playlists from content type or URL', () => {
    assert.equal(looksLikePlaylist('application/vnd.apple.mpegurl', 'http://x/v'), true)
    assert.equal(looksLikePlaylist('application/x-mpegURL; charset=utf-8', 'http://x/v'), true)
    assert.equal(looksLikePlaylist('video/mp2t', 'http://x/seg.ts'), false)
    assert.equal(looksLikePlaylist('text/plain', 'http://x/master.m3u8?t=1'), true)
    assert.equal(looksLikePlaylist(null, 'http://x/index.M3U8'), true)
    assert.equal(looksLikePlaylist('video/mp4', 'http://x/movie.mp4'), false)
  })

  it('rewrites relative, absolute and attribute playlist URIs', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="En",URI="audio/en.m3u8"',
      '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k.bin",IV=0x1',
      '#EXT-X-MAP:URI="https://cdn.example/init.mp4"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1',
      '720p/index.m3u8',
      'https://cdn.example/seg.ts?q=1',
      '# a plain comment https://example.com/untouched',
      '#EXT-X-KEY:METHOD=NONE',
      ''
    ].join('\n')
    const map = (abs: string): string => `/r/${encodeURIComponent(abs)}`
    const out = rewritePlaylist(playlist, 'https://cdn.example/v/1080p/master.m3u8', map)
    const encoded = (abs: string): string => map(abs)
    assert.ok(out.includes(`URI="${encoded('https://cdn.example/v/1080p/audio/en.m3u8')}"`))
    assert.ok(out.includes('URI="data:text/plain;base64,AAAA"'))
    assert.ok(out.includes(`URI="${encoded('https://keys.example/k.bin')}"`))
    assert.ok(out.includes(`URI="${encoded('https://cdn.example/init.mp4')}"`))
    assert.ok(out.includes(`\n${encoded('https://cdn.example/v/1080p/720p/index.m3u8')}\n`))
    assert.ok(out.includes(`\n${encoded('https://cdn.example/seg.ts?q=1')}\n`))
    assert.ok(out.includes('# a plain comment https://example.com/untouched'))
    assert.ok(out.includes('#EXT-X-KEY:METHOD=NONE'))
    assert.equal(rewritePlaylist('#EXTM3U\nseg.ts\n', 'not a url', map), '#EXTM3U\nseg.ts\n')
  })
})

describe('StreamRelay upstream proxy', () => {
  let main: FakeUpstream
  let other: FakeUpstream
  let relay: StreamRelay
  let session: Proxied['session']

  before(async () => {
    other = await startOtherUpstream()
    main = await startMainUpstream(other.base)
    relay = new StreamRelay()
    await relay.listen(0)
    const created = relay.createSession({
      url: `${main.base}/master.m3u8`,
      headers: { referer: REFERER, userAgent: UA, cookie: COOKIE }
    })
    assert.ok(created, 'session should be created')
    session = created
  })

  after(async () => {
    await relay.close()
    await main.close()
    await other.close()
  })

  it('binds loopback only and builds /d/<token>/<upstream-path> URLs', () => {
    assert.ok(relay.port > 0)
    assert.equal(relay.origin, `http://127.0.0.1:${relay.port}`)
    assert.ok(session.token.length >= 16)
    assert.equal(session.url, `${relay.origin}/d/${session.token}/master.m3u8`)
    assert.equal(relay.createSession({ url: 'ftp://example.com/x' }), null)
    assert.equal(relay.createSession({ url: 'not a url' }), null)
    assert.equal(session.proxy('data:text/plain,hi'), null)
    assert.equal(session.proxy('   '), null)
  })

  it('refuses the upstream without the required header and succeeds through the relay', async () => {
    const direct = await fetch(`${main.base}/master.m3u8`)
    assert.equal(direct.status, 403)
    await direct.text()

    const strictDirect = await fetch(`${main.base}/strict`)
    assert.equal(strictDirect.status, 403)
    await strictDirect.text()

    const proxied = session.proxy(`${main.base}/strict`)
    assert.ok(proxied)
    const viaRelay = await fetch(proxied)
    assert.equal(viaRelay.status, 200)
    assert.equal(await viaRelay.text(), 'strict-ok')
  })

  it('rewrites the master playlist so every follow-up URI goes through the relay', async () => {
    const res = await fetch(session.url)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /mpegurl/i)
    const text = await res.text()
    const token = session.token
    const relayBase = `${relay.origin}/d/${token}/`

    // relative variant + query, absolute same-origin variant, audio/subtitle
    // renditions on another origin, I-frame URIs
    assert.ok(text.includes(`${relayBase}1080p/index.m3u8?token=abc`))
    assert.ok(text.includes(`${relayBase}abs/720p.m3u8`))
    assert.ok(text.includes(session.proxy(`${other.base}/audio/ja.m3u8`) ?? 'missing-audio'))
    assert.ok(text.includes(session.proxy(`${other.base}/subs/en.vtt`) ?? 'missing-subs'))
    assert.ok(text.includes(`${relayBase}iframes/index.m3u8`))
    assert.ok(!text.includes(`${main.base}/`), 'upstream main origin must not leak into the playlist')
    assert.ok(!text.includes(`${other.base}/`), 'upstream cross origin must not leak into the playlist')
    assert.ok(text.startsWith('#EXTM3U'))
  })

  it('rewrites variant playlists (EXT-X-MAP, keys, segments) and serves the segments', async () => {
    const master = await (await fetch(session.url)).text()
    const variantUrl = master
      .split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('http') && line.includes('1080p/index.m3u8?token=abc'))
    assert.ok(variantUrl, 'rewritten variant URL should be absolute')

    const variantRes = await fetch(variantUrl)
    assert.equal(variantRes.status, 200)
    const variant = await variantRes.text()

    const mapUrl = /#EXT-X-MAP:URI="([^"]+)"/.exec(variant)?.[1]
    const keyUrl = /#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)"/.exec(variant)?.[1]
    const segmentUrls = variant
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('http'))
    assert.ok(mapUrl, 'EXT-X-MAP URI should be rewritten')
    assert.ok(keyUrl, 'EXT-X-KEY URI should be rewritten')
    assert.equal(segmentUrls.length, 2)
    for (const url of [mapUrl, keyUrl, ...segmentUrls]) {
      assert.ok(url.startsWith(`${relay.origin}/d/${session.token}/`), `not relayed: ${url}`)
    }

    const init = await fetch(mapUrl)
    assert.equal(init.status, 200)
    assert.equal(await init.text(), 'INIT')

    const key = await fetch(keyUrl)
    assert.equal(key.status, 200)
    assert.equal(await key.text(), 'KEYKEY')

    // seg-0.ts?n=0 requires referer + cookie + user-agent on the upstream
    const seg0 = await fetch(segmentUrls[0])
    assert.equal(seg0.status, 200)
    assert.equal(await seg0.text(), 'SEG0')
    const seg1 = await fetch(segmentUrls[1])
    assert.equal(seg1.status, 200)
    assert.equal(await seg1.text(), 'SEG1')
  })

  it('rewrites audio rendition playlists on another upstream host', async () => {
    const master = await (await fetch(session.url)).text()
    const audioUrl = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*URI="([^"]+)"/.exec(master)?.[1]
    assert.ok(audioUrl, 'audio rendition URI should exist')
    const audioRes = await fetch(audioUrl)
    assert.equal(audioRes.status, 200)
    const audioPlaylist = await audioRes.text()
    const segmentUrl = audioPlaylist
      .split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('http') && line.includes('ja-0.aac'))
    assert.ok(segmentUrl, 'audio segment should be rewritten to a relay URL')
    const segRes = await fetch(segmentUrl)
    assert.equal(segRes.status, 200)
    assert.equal(await segRes.text(), 'AUDIO')
  })

  it('follows upstream redirects and rewrites relative to the final playlist URL', async () => {
    const redirected = relay.createSession({
      url: `${main.base}/redirect`,
      headers: { referer: REFERER }
    })
    assert.ok(redirected)
    const res = await fetch(redirected.url)
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(text.includes(`${relay.origin}/d/${redirected.token}/1080p/index.m3u8?token=abc`))
  })

  it('passes subtitle VTT through with headers and without rewriting its text', async () => {
    const vttUrl = session.proxy(`${other.base}/subs/en.vtt`)
    assert.ok(vttUrl)
    const res = await fetch(vttUrl)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/vtt')
    assert.equal(await res.text(), VTT)
  })

  it('forwards Range, HEAD and full-body requests for MP4', async () => {
    const movieUrl = session.proxy(`${main.base}/movie.mp4`)
    assert.ok(movieUrl)

    const ranged = await fetch(movieUrl, { headers: { range: 'bytes=10-19' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('content-range'), `bytes 10-19/${MEDIA.length}`)
    assert.equal(ranged.headers.get('accept-ranges'), 'bytes')
    assert.equal(ranged.headers.get('content-length'), '10')
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), MEDIA.subarray(10, 20))

    const suffix = await fetch(movieUrl, { headers: { range: 'bytes=60-' } })
    assert.equal(suffix.status, 206)
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), MEDIA.subarray(60))

    const unsatisfiable = await fetch(movieUrl, { headers: { range: 'bytes=500-600' } })
    assert.equal(unsatisfiable.status, 416)
    assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${MEDIA.length}`)
    await unsatisfiable.arrayBuffer()

    const head = await fetch(movieUrl, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'video/mp4')
    assert.equal(head.headers.get('content-length'), String(MEDIA.length))
    assert.equal(head.headers.get('accept-ranges'), 'bytes')
    assert.equal((await head.arrayBuffer()).byteLength, 0)

    const full = await fetch(movieUrl)
    assert.equal(full.status, 200)
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), MEDIA)
  })

  it('gates every route behind a live random token', async () => {
    assert.equal((await fetch(`${relay.origin}/master.m3u8`)).status, 404)
    assert.equal((await fetch(`${relay.origin}/d/not-a-token/master.m3u8`)).status, 403)
    assert.equal((await fetch(`${relay.origin}/d//master.m3u8`)).status, 403)
    assert.equal((await fetch(`${relay.origin}/d/${session.token}`)).status, 404)
    assert.equal((await fetch(session.url, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${relay.origin}/d/${session.token}/nope.txt`)).status, 404)

    const temp = relay.createSession({
      url: `${main.base}/strict`,
      headers: { referer: REFERER, userAgent: UA, cookie: COOKIE }
    })
    assert.ok(temp)
    assert.notEqual(temp.token, session.token)
    assert.equal((await fetch(temp.url)).status, 200)
    const proxyUrl = temp.proxy(`${main.base}/strict`)
    assert.ok(proxyUrl)
    relay.dropSession(temp.token)
    assert.equal((await fetch(temp.url)).status, 403)
    assert.equal((await fetch(proxyUrl)).status, 403)
    assert.equal(temp.proxy(`${main.base}/strict`), null)
  })
})

describe('StreamRelay lifecycle', () => {
  let main: FakeUpstream
  let other: FakeUpstream

  before(async () => {
    other = await startOtherUpstream()
    main = await startMainUpstream(other.base)
  })

  after(async () => {
    await main.close()
    await other.close()
  })

  it('drops all sessions on teardown and refuses new work', async () => {
    const relay = new StreamRelay()
    const port = await relay.listen(0)
    assert.ok(port > 0)
    const session = relay.createSession({
      url: `${main.base}/master.m3u8`,
      headers: { referer: REFERER }
    })
    assert.ok(session)
    assert.equal((await fetch(session.url)).status, 200)

    await relay.close()
    await assert.rejects(fetch(session.url))
    assert.equal(session.proxy(`${main.base}/master.m3u8`), null)
    assert.equal(relay.createSession({ url: `${main.base}/master.m3u8` }), null)
    assert.equal(relay.port, 0)
  })

  it('walks the port ladder when the preferred port is taken', async () => {
    const blocker = net.createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    const blockedPort = (blocker.address() as AddressInfo).port
    const relay = new StreamRelay({ port: blockedPort })
    try {
      const bound = await relay.listen()
      assert.notEqual(bound, blockedPort)
      assert.ok(bound > 0)
      assert.equal(relay.port, bound)
    } finally {
      await relay.close()
      await new Promise<void>(resolve => blocker.close(() => resolve()))
    }
  })
})

describe('stream source registry', () => {
  const input: StreamResolveInput = {
    id: { kind: 'anime', title: 'Frieren', anilistId: 154587 } satisfies TitleId,
    episode: 1,
    audio: 'sub'
  }

  function candidate(sourceId: string, url: string): StreamCandidate {
    return { sourceId, label: `${sourceId} 1080p sub`, url }
  }

  it('runs sources in config order, passes options and dedupes by URL', async () => {
    const seen: Array<{ id: string; timeoutMs: number; hasSignal: boolean }> = []
    const make = (id: string, list: StreamCandidate[]): StreamSource => ({
      id,
      label: id,
      kind: 'api',
      async resolve(_input, opts) {
        seen.push({ id, timeoutMs: opts.timeoutMs, hasSignal: opts.signal instanceof AbortSignal })
        return list
      }
    })
    registerStreamSource(
      make('test-reg-alpha', [
        candidate('test-reg-alpha', 'https://a.example/1.m3u8'),
        candidate('test-reg-alpha', 'https://a.example/2.m3u8')
      ])
    )
    registerStreamSource(
      make('test-reg-beta', [
        candidate('test-reg-beta', 'https://a.example/2.m3u8'),
        candidate('test-reg-beta', 'https://b.example/1.m3u8')
      ])
    )

    const ids = listStreamSources().map(source => source.id)
    assert.ok(ids.includes('test-reg-alpha'))
    assert.ok(ids.includes('test-reg-beta'))
    assert.ok(ids.indexOf('test-reg-alpha') < ids.indexOf('test-reg-beta'))

    const out = await resolveStreamLane(input, {
      sources: ['test-reg-beta', 'test-reg-alpha', 'test-reg-missing'],
      timeoutMs: 900
    })
    assert.deepEqual(
      out.map(c => `${c.sourceId} ${c.url}`),
      [
        'test-reg-beta https://a.example/2.m3u8',
        'test-reg-beta https://b.example/1.m3u8',
        'test-reg-alpha https://a.example/1.m3u8'
      ]
    )
    assert.deepEqual(seen.map(s => s.id), ['test-reg-beta', 'test-reg-alpha'])
    for (const call of seen) {
      assert.equal(call.timeoutMs, 900)
      assert.equal(call.hasSignal, true)
    }
  })

  it('returns nothing when no source is enabled or the signal is already aborted', async () => {
    let called = false
    registerStreamSource({
      id: 'test-reg-flag',
      label: 'flag',
      kind: 'api',
      async resolve() {
        called = true
        return [candidate('test-reg-flag', 'https://flag.example/1.m3u8')]
      }
    })
    assert.deepEqual(await resolveStreamLane(input, { sources: [] }), [])
    assert.deepEqual(await resolveStreamLane(input, { sources: ['test-reg-missing'] }), [])
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(
      await resolveStreamLane(input, { sources: ['test-reg-flag'], signal: controller.signal }),
      []
    )
    assert.equal(called, false)
  })

  it('never throws when sources fail, reject or hang', async () => {
    registerStreamSource({
      id: 'test-reg-boom',
      label: 'boom',
      kind: 'api',
      resolve() {
        throw new Error('sync boom')
      }
    })
    registerStreamSource({
      id: 'test-reg-reject',
      label: 'reject',
      kind: 'api',
      async resolve() {
        throw new Error('async boom')
      }
    })
    registerStreamSource({
      id: 'test-reg-slow',
      label: 'slow',
      kind: 'api',
      resolve(_input, opts) {
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
    })
    registerStreamSource({
      id: 'test-reg-ok',
      label: 'ok',
      kind: 'api',
      async resolve() {
        return [
          candidate('test-reg-ok', 'https://ok.example/1.m3u8'),
          { ...candidate('test-reg-ok', 'not-a-url'), url: 'not-a-url' }
        ]
      }
    })

    const started = Date.now()
    const out = await resolveStreamLane(input, {
      sources: ['test-reg-boom', 'test-reg-reject', 'test-reg-slow', 'test-reg-ok'],
      timeoutMs: 40
    })
    assert.deepEqual(out.map(c => c.url), ['https://ok.example/1.m3u8'])
    assert.ok(Date.now() - started < 2000, 'a hanging source must not hold the lane open')

    const controller = new AbortController()
    registerStreamSource({
      id: 'test-reg-hang2',
      label: 'hang2',
      kind: 'api',
      resolve() {
        return new Promise(() => {})
      }
    })
    const pending = resolveStreamLane(input, {
      sources: ['test-reg-hang2'],
      timeoutMs: 5_000,
      signal: controller.signal
    })
    controller.abort()
    assert.deepEqual(await pending, [])
  })

  it('replaces a source registered twice without changing its order', async () => {
    registerStreamSource({
      id: 'test-reg-alpha',
      label: 'alpha v2',
      kind: 'api',
      async resolve() {
        return []
      }
    })
    const sources = listStreamSources()
    const ids = sources.map(source => source.id)
    assert.ok(ids.indexOf('test-reg-alpha') >= 0)
    assert.ok(ids.indexOf('test-reg-alpha') < ids.indexOf('test-reg-beta'))
    assert.equal(sources.find(source => source.id === 'test-reg-alpha')?.label, 'alpha v2')
  })

  it('exposes the stream-lane contracts from src/types.ts', () => {
    const lane: Lane = 'stream'
    const headers: StreamHeaders = { referer: REFERER }
    const title: TitleId = { kind: 'movie', imdb: 'tt1234567', title: 'Example', year: 2024 }
    assert.equal(lane, 'stream')
    assert.equal(headers.referer, REFERER)
    assert.equal(title.imdb, 'tt1234567')
  })
})
