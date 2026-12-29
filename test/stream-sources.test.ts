import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo, IncomingMessage, ServerResponse } from 'node:http'
import {
  createAutoEmbedSource,
  parseAutoEmbedIframe,
  parseAutoEmbedPlayer,
  parseAutoEmbedVaSrc,
  autoEmbedPath
} from '../src/streams/sources/autoembed.js'
import {
  createTwoEmbedSource,
  parseTwoEmbedIframe,
  twoEmbedPath
} from '../src/streams/sources/twoembed.js'
import {
  createVidsrcSource,
  extractJsonObject,
  parseVidsrcEmbed,
  parseVidsrcPlay,
  parseVidsrcSubs,
  vidsrcEmbedPath
} from '../src/streams/sources/vidsrc.js'
import {
  bestPlaylistQuality,
  candidateLabel,
  fetchLimitedText,
  finalizeCandidates,
  parseMasterPlaylistHeights,
  parseQualityLabel,
  qualityRank,
  resolveUrl
} from '../src/streams/sources/util.js'
import type { StreamCandidate, TitleId } from '../src/streams/types.js'

/* ------------------------------------------------------------------ *
 * Recorded fixtures (trimmed live responses, 2026-12-27)
 * ------------------------------------------------------------------ */

// vidsrc.buzz /embed/movie/{imdb}: `var Q` names/fields match the live page.
const MOVIE_EMBED_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>VidSrc Player</title></head>
<body>
<script>
  var Q = {"type":"movie","id":"tt0816692","s":0,"e":0,"t":"tok-movie-123","ap":false,"ssr":{"status":"ok","more":true,"title":"Interstellar","servers":[
    {"ref":"ref-xpt1","h":null,"k":"bbf88b4bc9d8","name":"Server XPT1 \\u00b7 1080p","lang":null},
    {"ref":"ref-nxf1","h":null,"k":"deb2cfb39f5f","name":"Server NXF1-Hindi \\u00b7 MP4","lang":"Hindi"},
    {"ref":"ref-xpt2","h":null,"k":"818f3ca0682c","name":"Server XPT2 \\u00b7 720p","lang":null},
    {"ref":"ref-dead","h":null,"k":"111111111111","name":"Server DEAD1 \\u00b7 720p","lang":null},
    {"ref":"ref-cf","h":null,"k":"222222222222","name":"Server CF1 \\u00b7 1080p","lang":null},
    {"ref":"ref-mirror","h":null,"k":"333333333333","name":"Server MIRROR \\u00b7 1080p","lang":null}
  ]}};
  var SB = sandboxVerdict();
</script>
</body></html>`

const TV_EMBED_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>VidSrc Player</title></head>
<body>
<script>
  var Q = {"type":"tv","id":"tt0903747","s":1,"e":1,"t":"tok-tv-456","ap":false,"ssr":{"status":"ok","title":"Breaking Bad","servers":[
    {"ref":"ref-tv1","h":null,"k":"85bb20fe020c","name":"Server VRS1-Hindi","lang":"Hindi"}
  ]}};
</script>
</body></html>`

const MASTER_1080 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=838530,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
/_stream?id=low
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2"
/_stream?id=mid
#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
/_stream?id=high
`

const MASTER_720 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=838530,RESOLUTION=640x360
/_stream?id=low
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
/_stream?id=mid
`

const TV_MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
/_stream?id=tv-720
#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080
/_stream?id=tv-1080
`

const MOVIE_SUBS_FIXTURE = {
  subs: [
    { label: 'English', lang: 'English', cc: 'us', ref: 'sub-ref-1' },
    { label: 'Spanish', lang: 'Spanish', cc: 'es', ref: 'sub-ref-2' },
    // duplicate ref as served by the live API → must dedupe
    { label: 'English', lang: 'English', cc: 'us', ref: 'sub-ref-1' }
  ]
}

const TV_SUBS_FIXTURE = {
  subs: [{ label: 'English', lang: 'English', cc: 'us', ref: 'sub-tv-1' }]
}

// AutoEmbed player page: `data-api` on the pf iframe (live 2026-12-27).
const AUTOEMBED_PLAYER_HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<iframe id="pf" data-api="/embed/va_src.php?path=%2Fembed%2Fmovie%2Ftt0816692" allow="autoplay;fullscreen" allowfullscreen referrerpolicy="origin"></iframe>
<script>/* trimmed player bundle */</script>
</body></html>`

// Current va_src.php answer: an HTML placeholder page without stream data.
const AUTOEMBED_VA_PLACEHOLDER_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Player</title></head>
<body><main><h1>Cloud video hosting</h1><p>Trimmed placeholder page.</p></main></body></html>`

// Earlier va_src.php answer: JSON pointing at a captcha-gated landing page.
const AUTOEMBED_VA_LEGACY_JSON =
  '{"src":"https://stellarconductornexus.com/embed_player_va/movie/tt0816692?va=kPLaSAQuu9ipqH7OM0b_jNNL9oJqgJnVD2Bcv14eKSj5fytMmkcybdo44LG4PhJftA2CIGwV9lMHd3znj89pKf0jfpX2ahfGi4ceGHSAoKY3u2qtjS9E9mA1-_ZxKHfTuGHs1T67Z5efug"}'

/* ------------------------------------------------------------------ *
 * Local fixture servers (no live network)
 * ------------------------------------------------------------------ */

interface RecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
}

interface FixtureServer {
  base: string
  origin: string
  requests: RecordedRequest[]
  handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void
  close(): Promise<void>
}

function startFixtureServer(
  handler: (req: IncomingMessage, res: ServerResponse, url: URL, origin: () => string) => void
): Promise<FixtureServer> {
  const state: FixtureServer = {
    base: '',
    origin: '',
    requests: [],
    handler: () => {},
    close: async () => {}
  }
  const server = http.createServer((req, res) => {
    const raw = req.url ?? '/'
    state.requests.push({ method: req.method ?? 'GET', url: raw, headers: { ...req.headers } })
    let url: URL
    try {
      url = new URL(raw, 'http://fixture.local')
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    try {
      handler(req, res, url, () => state.origin)
    } catch {
      res.writeHead(500)
      res.end()
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null
      const port = addr ? addr.port : 0
      state.base = `http://127.0.0.1:${port}`
      state.origin = state.base
      state.close = () =>
        new Promise<void>(done => {
          server.closeAllConnections()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function sendHtml(res: ServerResponse, html: string, status = 200): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
}

function sendText(res: ServerResponse, text: string, contentType: string, status = 200): void {
  res.writeHead(status, { 'content-type': contentType })
  res.end(text)
}

const movieId: TitleId = { kind: 'movie', imdb: 'tt0816692', title: 'Interstellar', year: 2014 }
const seriesId: TitleId = { kind: 'series', imdb: 'tt0903747', title: 'Breaking Bad', year: 2008 }
const animeId: TitleId = { kind: 'anime', anilistId: 154587, title: 'Frieren' }

describe('stream source helpers', () => {
  it('extracts a balanced JSON object after a marker', () => {
    const html = 'x <script>var Q = {"a":"}{\\"","b":{"c":[1,2]}}; var R = {};</script>'
    assert.deepEqual(extractJsonObject(html, 'var Q'), { a: '}{"', b: { c: [1, 2] } })
    assert.equal(extractJsonObject('no marker here', 'var Q'), null)
    assert.equal(extractJsonObject('var Q = {broken', 'var Q'), null)
  })

  it('resolves relative and protocol-relative URLs', () => {
    assert.equal(resolveUrl('/_stream?id=abc', 'https://vidsrc.buzz/pl/api.php?a=play'), 'https://vidsrc.buzz/_stream?id=abc')
    assert.equal(resolveUrl('//player.autoembed.me/embed/movie/tt0816692', 'https://autoembed.me/'), 'https://player.autoembed.me/embed/movie/tt0816692')
    assert.equal(resolveUrl('javascript:alert(1)', 'https://x.test/'), null)
    assert.equal(resolveUrl('   ', 'https://x.test/'), null)
  })

  it('parses quality labels and sorts best first', () => {
    assert.equal(parseQualityLabel('Server XPT1 · 1080p'), '1080p')
    assert.equal(parseQualityLabel('BrBa.S01E01.720p.BrRip.mkv'), '720p')
    assert.equal(parseQualityLabel('4K HDR'), '2160p')
    assert.equal(parseQualityLabel('Server NXF1-Hindi · MP4'), undefined)
    assert.equal(qualityRank('1080p'), 1080)
    assert.equal(qualityRank(undefined), 0)

    const mk = (url: string, quality?: string): StreamCandidate => ({
      sourceId: 'vidsrc',
      label: url,
      url,
      ...(quality !== undefined ? { quality } : {})
    })
    const sorted = finalizeCandidates([
      mk('u1'),
      mk('u2', '720p'),
      mk('u3', '1080p'),
      mk('u4', '720p'),
      mk('u3', '1080p')
    ])
    assert.deepEqual(sorted.map(c => c.url), ['u3', 'u2', 'u4', 'u1'])
  })

  it('reads HLS master playlist heights and labels candidates', () => {
    assert.deepEqual(parseMasterPlaylistHeights(MASTER_1080), [1080, 720, 360])
    assert.deepEqual(parseMasterPlaylistHeights('#EXTM3U\n#EXTINF:15,\nseg.ts'), [])
    assert.equal(bestPlaylistQuality(MASTER_720), '720p')
    assert.equal(bestPlaylistQuality('#EXTM3U\n', '480p'), '480p')

    assert.equal(candidateLabel('hiyori', { quality: '1080p', language: 'sub' }), 'hiyori 1080p sub')
    assert.equal(candidateLabel('vidsrc', { quality: '1080p', language: 'en' }), 'vidsrc 1080p')
    assert.equal(candidateLabel('vidsrc', { quality: '1080p', language: 'hindi' }), 'vidsrc 1080p hindi')
    assert.equal(
      candidateLabel('vidsrc', { language: 'hindi', fallback: 'Server NXF1-Hindi · MP4' }),
      'vidsrc Server NXF1-Hindi · MP4'
    )
    assert.equal(candidateLabel('vidsrc', {}), 'vidsrc stream')
  })
})

describe('vidsrc parsers', () => {
  it('parses the embed page token and servers', () => {
    const embed = parseVidsrcEmbed(MOVIE_EMBED_HTML)
    assert.equal(embed?.token, 'tok-movie-123')
    assert.equal(embed?.type, 'movie')
    assert.equal(embed?.id, 'tt0816692')
    assert.equal(embed?.season, 0)
    assert.equal(embed?.servers.length, 6)
    assert.deepEqual(embed?.servers[0], { ref: 'ref-xpt1', name: 'Server XPT1 · 1080p' })
    assert.equal(embed?.servers[1]?.lang, 'Hindi')
    assert.equal(parseVidsrcEmbed('<html>no player</html>'), null)
    assert.equal(parseVidsrcEmbed('var Q = {"ssr":{"servers":[]}};'), null)
  })

  it('parses play answers: relative HLS, direct file, errors', () => {
    const playUrl = 'https://vidsrc.buzz/pl/api.php?a=play&ref=x&t=y'
    assert.deepEqual(
      parseVidsrcPlay({ url: '/_stream?id=8aa55e74817a4c49e2335f88817acf72', type: 'hls' }, playUrl),
      { url: 'https://vidsrc.buzz/_stream?id=8aa55e74817a4c49e2335f88817acf72', kind: 'hls' }
    )
    assert.deepEqual(
      parseVidsrcPlay(
        {
          url: 'https://s1.streamflixserver.site/tv/breakingbad/s1/BrBa.S01E01.720p.BrRip.x264.mkv',
          type: 'mp4'
        },
        playUrl
      ),
      {
        url: 'https://s1.streamflixserver.site/tv/breakingbad/s1/BrBa.S01E01.720p.BrRip.x264.mkv',
        kind: 'file'
      }
    )
    // type missing → infer from the extension
    assert.equal(parseVidsrcPlay({ url: 'https://cdn.test/master.m3u8' }, playUrl)?.kind, 'hls')
    assert.equal(parseVidsrcPlay({ url: 'https://cdn.test/video.mp4' }, playUrl)?.kind, 'file')
    assert.equal(parseVidsrcPlay({ error: 'unavailable' }, playUrl), null)
    assert.equal(parseVidsrcPlay({ url: '/opaque/endpoint', type: 'weird' }, playUrl), null)
    assert.equal(parseVidsrcPlay(null, playUrl), null)
  })

  it('parses subtitle lists into deduped absolute URLs', () => {
    const subs = parseVidsrcSubs(MOVIE_SUBS_FIXTURE, 'https://vidsrc.buzz')
    assert.equal(subs.length, 2)
    assert.deepEqual(subs[0], {
      url: 'https://vidsrc.buzz/pl/api.php?a=sub&ref=sub-ref-1',
      label: 'English',
      language: 'English'
    })
    assert.equal(subs[1]?.url, 'https://vidsrc.buzz/pl/api.php?a=sub&ref=sub-ref-2')
    assert.deepEqual(
      parseVidsrcSubs({ subs: [{ label: 'Direct', lang: 'en', url: 'https://cdn.test/s.vtt' }] }, 'https://vidsrc.buzz'),
      [{ url: 'https://cdn.test/s.vtt', label: 'Direct', language: 'en' }]
    )
    assert.deepEqual(parseVidsrcSubs({ error: 'nope' }, 'https://vidsrc.buzz'), [])
  })

  it('builds embed paths only for usable ids', () => {
    assert.equal(vidsrcEmbedPath(movieId), '/embed/movie/tt0816692')
    assert.equal(vidsrcEmbedPath(seriesId, 1, 1), '/embed/tv/tt0903747/1/1')
    assert.equal(vidsrcEmbedPath(seriesId), null)
    assert.equal(vidsrcEmbedPath(seriesId, 1, 0), null)
    assert.equal(vidsrcEmbedPath(animeId), null)
    assert.equal(vidsrcEmbedPath({ kind: 'movie', title: 'No imdb' }), null)
  })
})

describe('2embed and autoembed parsers', () => {
  it('finds the 2Embed iframe and paths', () => {
    const page = `<html><body><iframe src="about:blank"></iframe><iframe src="https://vidsrc.buzz/embed/movie/157336?b=2embed"></iframe></body></html>`
    assert.equal(
      parseTwoEmbedIframe(page, 'https://www.2embed.cc/embed/tt0816692'),
      'https://vidsrc.buzz/embed/movie/157336?b=2embed'
    )
    assert.equal(parseTwoEmbedIframe('<p>nothing</p>', 'https://www.2embed.cc/'), null)
    assert.equal(twoEmbedPath(movieId), '/embed/tt0816692')
    assert.equal(twoEmbedPath(seriesId, 1, 1), '/embedtv/tt0903747&s=1&e=1')
    assert.equal(twoEmbedPath(seriesId, 1), null)
    assert.equal(twoEmbedPath(animeId), null)
  })

  it('parses AutoEmbed iframe, player endpoint and va_src answers', () => {
    const page = `<iframe id="player_iframe" src="//player.autoembed.me/embed/movie/tt0816692"></iframe>`
    assert.equal(
      parseAutoEmbedIframe(page, 'https://autoembed.me/movie/imdb/tt0816692'),
      'https://player.autoembed.me/embed/movie/tt0816692'
    )
    assert.equal(
      parseAutoEmbedPlayer(AUTOEMBED_PLAYER_HTML, 'https://player.autoembed.me/embed/movie/tt0816692'),
      'https://player.autoembed.me/embed/va_src.php?path=%2Fembed%2Fmovie%2Ftt0816692'
    )
    assert.equal(parseAutoEmbedPlayer('<html>no player</html>', 'https://player.autoembed.me/'), null)
    assert.equal(parseAutoEmbedVaSrc(AUTOEMBED_VA_LEGACY_JSON)?.startsWith('https://stellarconductornexus.com/'), true)
    assert.equal(parseAutoEmbedVaSrc(AUTOEMBED_VA_PLACEHOLDER_HTML), null)
    assert.equal(parseAutoEmbedVaSrc('{broken'), null)
    assert.equal(autoEmbedPath(movieId), '/movie/imdb/tt0816692')
    assert.equal(autoEmbedPath(seriesId, 1, 1), '/tv/imdb/tt0903747-1-1')
    assert.equal(autoEmbedPath(seriesId), null)
  })
})

/* ------------------------------------------------------------------ *
 * Resolve chains against fixture servers
 * ------------------------------------------------------------------ */

describe('stream source resolve', () => {
  let buzz: FixtureServer
  let two: FixtureServer
  let auto: FixtureServer
  let slow: FixtureServer

  before(async () => {
    buzz = await startFixtureServer((req, res, url, origin) => {
      const path = url.pathname
      const q = url.searchParams
      // The real site rejects non-browser UAs (project UA → 403 on play).
      if (/torrential\//i.test(String(req.headers['user-agent'] ?? ''))) {
        return sendText(res, 'blocked', 'text/plain', 403)
      }
      if (path === '/pl/api.php' && q.get('a') === 'play') {
        const ref = q.get('ref')
        if (ref === 'ref-xpt1' || ref === 'ref-mirror') return sendJson(res, { url: '/_stream?id=master1', type: 'hls' })
        if (ref === 'ref-xpt2') return sendJson(res, { url: '/_stream?id=master720', type: 'hls' })
        if (ref === 'ref-nxf1') return sendJson(res, { url: `${origin()}/files/nxf1.mkv`, type: 'mp4' })
        if (ref === 'ref-cf') return sendJson(res, { url: `${origin()}/files/cf.mkv`, type: 'mp4' })
        if (ref === 'ref-tv1') return sendJson(res, { url: '/_stream?id=tvmaster', type: 'hls' })
        return sendJson(res, { error: 'unavailable' }, 502)
      }
      if (path === '/pl/api.php' && q.get('a') === 'subs') {
        return sendJson(res, q.get('type') === 'tv' ? TV_SUBS_FIXTURE : MOVIE_SUBS_FIXTURE)
      }
      if (path === '/_stream') {
        const id = q.get('id')
        if (id === 'master1') return sendText(res, MASTER_1080, 'application/x-mpegurl')
        if (id === 'master720') return sendText(res, MASTER_720, 'application/x-mpegurl')
        if (id === 'tvmaster') return sendText(res, TV_MASTER, 'application/x-mpegurl')
        return sendText(res, 'not found', 'text/plain', 404)
      }
      if (path === '/files/nxf1.mkv') {
        res.writeHead(206, { 'content-type': 'video/x-matroska', 'content-range': 'bytes 0-1023/9999999' })
        res.end()
        return
      }
      if (path === '/files/cf.mkv') {
        return sendHtml(res, '<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>', 403)
      }
      if (path.startsWith('/embed/movie/')) return sendHtml(res, MOVIE_EMBED_HTML)
      if (path.startsWith('/embed/tv/')) return sendHtml(res, TV_EMBED_HTML)
      return sendText(res, 'not found', 'text/plain', 404)
    })

    two = await startFixtureServer((req, res, url, origin) => {
      if (/torrential\//i.test(String(req.headers['user-agent'] ?? ''))) {
        return sendText(res, 'blocked', 'text/plain', 403)
      }
      if (url.pathname === '/embed/tt0816692') {
        return sendHtml(
          res,
          `<html><body><iframe src="${buzz.base}/embed/movie/157336?b=2embed"></iframe></body></html>`
        )
      }
      if (url.pathname === '/embedtv/tt0903747&s=1&e=1') {
        return sendHtml(
          res,
          `<html><body><iframe src="${buzz.base}/embed/tv/1396/1/1?b=2embed"></iframe></body></html>`
        )
      }
      void origin
      return sendText(res, 'not found', 'text/plain', 404)
    })

    auto = await startFixtureServer((req, res, url) => {
      if (/torrential\//i.test(String(req.headers['user-agent'] ?? ''))) {
        return sendText(res, 'blocked', 'text/plain', 403)
      }
      if (url.pathname === '/movie/imdb/tt0816692') {
        return sendHtml(res, '<html><body><iframe id="player_iframe" src="/player/embed/movie/tt0816692"></iframe></body></html>')
      }
      if (url.pathname === '/player/embed/movie/tt0816692') {
        return sendHtml(res, AUTOEMBED_PLAYER_HTML)
      }
      if (url.pathname === '/embed/va_src.php') {
        return sendHtml(res, AUTOEMBED_VA_PLACEHOLDER_HTML)
      }
      if (url.pathname === '/tv/imdb/tt0903747-1-1') {
        return sendHtml(res, '<html><body><iframe id="player_iframe" src="/player/embed/tv/tt0903747/1/1"></iframe></body></html>')
      }
      if (url.pathname === '/player/embed/tv/tt0903747/1/1') {
        return sendHtml(
          res,
          '<html><body><iframe id="pf" data-api="/embed/va_src.php?path=%2Flegacy%2Ftv"></iframe></body></html>'
        )
      }
      if (url.pathname === '/embed/va_src.php' && url.searchParams.get('path') === '/legacy/tv') {
        return sendText(res, AUTOEMBED_VA_LEGACY_JSON, 'application/json')
      }
      return sendText(res, 'not found', 'text/plain', 404)
    })

    slow = await startFixtureServer(() => {
      // never answers — exercises the per-hop timeout
    })
  })

  after(async () => {
    await Promise.all([buzz.close(), two.close(), auto.close(), slow.close()])
  })

  beforeEach(() => {
    buzz.requests.length = 0
    two.requests.length = 0
    auto.requests.length = 0
  })

  it('resolves every playable movie server, best first, with headers and subtitles', async () => {
    const source = createVidsrcSource(buzz.base)
    assert.equal(source.id, 'vidsrc')
    assert.equal(source.kind, 'api')
    const candidates = await source.resolve({ id: movieId }, { timeoutMs: 8_000 })

    // XPT1 (1080p HLS), XPT2 (720p HLS), NXF1 (MP4, quality unknown → last).
    // DEAD (502), CF (Cloudflare 403) and the duplicate mirror are dropped.
    assert.deepEqual(candidates.map(c => c.url), [
      `${buzz.base}/_stream?id=master1`,
      `${buzz.base}/_stream?id=master720`,
      `${buzz.base}/files/nxf1.mkv`
    ])
    assert.deepEqual(candidates.map(c => c.quality), ['1080p', '720p', undefined])
    assert.deepEqual(candidates.map(c => c.label), [
      'vidsrc 1080p',
      'vidsrc 720p',
      'vidsrc Server NXF1-Hindi · MP4'
    ])
    assert.deepEqual(candidates.map(c => c.language), ['en', 'en', 'hindi'])
    assert.ok(candidates.every(c => c.sourceId === 'vidsrc'))

    // Every candidate carries Referer + browser UA (relay-required).
    for (const candidate of candidates) {
      assert.equal(candidate.headers?.referer, `${buzz.base}/`)
      assert.match(candidate.headers?.userAgent ?? '', /Firefox\/127\.0/)
    }
    // Subtitles are attached to every candidate, deduped, absolute.
    for (const candidate of candidates) {
      assert.deepEqual(candidate.subtitles, [
        { url: `${buzz.base}/pl/api.php?a=sub&ref=sub-ref-1`, label: 'English', language: 'English' },
        { url: `${buzz.base}/pl/api.php?a=sub&ref=sub-ref-2`, label: 'Spanish', language: 'Spanish' }
      ])
    }

    // The chain sent the right Referers and used the embed token.
    const embedReq = buzz.requests.find(r => r.url === '/embed/movie/tt0816692')
    assert.equal(embedReq?.headers.referer, `${buzz.base}/`)
    const playReq = buzz.requests.find(r => r.url.includes('a=play') && r.url.includes('ref=ref-xpt1'))
    assert.equal(playReq?.headers.referer, `${buzz.base}/embed/movie/tt0816692`)
    assert.ok(playReq?.url.includes('t=tok-movie-123'))
    const streamReq = buzz.requests.find(r => r.url === '/_stream?id=master1')
    assert.equal(streamReq?.headers.referer, `${buzz.base}/`)
    const subsReq = buzz.requests.find(r => r.url.includes('a=subs'))
    assert.ok(subsReq?.url.includes('type=movie'))
    assert.ok(subsReq?.url.includes('id=tt0816692'))
    assert.ok(subsReq?.url.includes('s=0&e=0'))
    assert.ok(subsReq?.url.includes('t=tok-movie-123'))
  })

  it('resolves a TV episode and queries episode subtitles', async () => {
    const source = createVidsrcSource(buzz.base)
    const candidates = await source.resolve({ id: seriesId, season: 1, episode: 1 }, { timeoutMs: 8_000 })
    assert.equal(candidates.length, 1)
    const candidate = candidates[0]!
    assert.equal(candidate.url, `${buzz.base}/_stream?id=tvmaster`)
    assert.equal(candidate.quality, '1080p')
    assert.equal(candidate.language, 'hindi')
    assert.equal(candidate.label, 'vidsrc 1080p hindi')
    assert.deepEqual(candidate.subtitles, [
      { url: `${buzz.base}/pl/api.php?a=sub&ref=sub-tv-1`, label: 'English', language: 'English' }
    ])
    const subsReq = buzz.requests.find(r => r.url.includes('a=subs'))
    assert.ok(subsReq?.url.includes('type=tv'))
    assert.ok(subsReq?.url.includes('id=tt0903747'))
    assert.ok(subsReq?.url.includes('s=1&e=1'))
    assert.ok(buzz.requests.some(r => r.url === '/embed/tv/tt0903747/1/1'))
  })

  it('returns [] for unusable ids, missing embeds and dead upstreams', async () => {
    const source = createVidsrcSource(buzz.base)
    assert.deepEqual(await source.resolve({ id: animeId }, { timeoutMs: 2_000 }), [])
    assert.deepEqual(await source.resolve({ id: seriesId }, { timeoutMs: 2_000 }), [])
    assert.deepEqual(await source.resolve({ id: { kind: 'movie', title: 'No imdb' } }, { timeoutMs: 2_000 }), [])
    // embed 404
    const missing = createVidsrcSource(`${buzz.base}/missing`)
    assert.deepEqual(await missing.resolve({ id: { kind: 'movie', imdb: 'tt9999999', title: 'Nope' } }, { timeoutMs: 2_000 }), [])
    // unreachable host
    const dead = createVidsrcSource('http://127.0.0.1:1')
    assert.deepEqual(await dead.resolve({ id: movieId }, { timeoutMs: 500 }), [])
    // already-aborted signal
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(await source.resolve({ id: movieId }, { timeoutMs: 2_000, signal: controller.signal }), [])
  })

  it('enforces its timeout without throwing', async () => {
    const source = createVidsrcSource(slow.base)
    const started = Date.now()
    const candidates = await source.resolve({ id: movieId }, { timeoutMs: 250 })
    assert.deepEqual(candidates, [])
    assert.ok(Date.now() - started < 3_000)
  })

  it('caps oversized responses', async () => {
    const big = await startFixtureServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('x'.repeat(2_000))
    })
    try {
      const first = await fetchLimitedText(`${big.base}/`, { timeoutMs: 2_000, maxChars: 1_000 })
      const second = await fetchLimitedText(`${big.base}/`, { timeoutMs: 2_000, maxChars: 5_000 })
      assert.equal(first, null)
      assert.equal(second?.length, 2_000)
    } finally {
      await big.close()
    }
  })

  it('resolves through 2Embed as a fallback source', async () => {
    const source = createTwoEmbedSource(two.base)
    assert.equal(source.id, 'twoembed')
    const movie = await source.resolve({ id: movieId }, { timeoutMs: 8_000 })
    assert.deepEqual(movie.map(c => c.url), [
      `${buzz.base}/_stream?id=master1`,
      `${buzz.base}/_stream?id=master720`,
      `${buzz.base}/files/nxf1.mkv`
    ])
    assert.ok(movie.every(c => c.sourceId === 'twoembed' && c.label.startsWith('2embed ')))
    assert.equal(movie[0]?.label, '2embed 1080p')
    assert.equal(movie[0]?.subtitles?.length, 2)
    assert.ok(two.requests.some(r => r.url === '/embed/tt0816692'))
    // the play call carried the 2embed iframe URL as Referer
    const playReq = buzz.requests.find(r => r.url.includes('ref=ref-xpt1'))
    assert.equal(playReq?.headers.referer, `${buzz.base}/embed/movie/157336?b=2embed`)

    const tv = await source.resolve({ id: seriesId, season: 1, episode: 1 }, { timeoutMs: 8_000 })
    assert.equal(tv.length, 1)
    assert.equal(tv[0]?.label, '2embed 1080p hindi')
    assert.ok(two.requests.some(r => r.url === '/embedtv/tt0903747&s=1&e=1'))
  })

  it('returns [] from AutoEmbed while upstream stays placeholder/captcha-gated', async () => {
    const source = createAutoEmbedSource(auto.base)
    assert.equal(source.id, 'autoembed')
    assert.deepEqual(await source.resolve({ id: movieId }, { timeoutMs: 8_000 }), [])
    // full chain was attempted: page → player → va_src placeholder
    assert.ok(auto.requests.some(r => r.url === '/movie/imdb/tt0816692'))
    assert.ok(auto.requests.some(r => r.url === '/player/embed/movie/tt0816692'))
    assert.ok(auto.requests.some(r => r.url.startsWith('/embed/va_src.php?path=')))

    // legacy answer points at a captcha landing page, not a stream → [] as well
    auto.requests.length = 0
    assert.deepEqual(await source.resolve({ id: seriesId, season: 1, episode: 1 }, { timeoutMs: 8_000 }), [])
    assert.ok(auto.requests.some(r => r.url === '/tv/imdb/tt0903747-1-1'))
    assert.ok(auto.requests.some(r => r.url === '/embed/va_src.php?path=%2Flegacy%2Ftv'))
  })
})
