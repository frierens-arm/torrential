import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import type { AddressInfo, Socket } from 'node:net'
import {
  MPV_POSITION_THROTTLE_MS,
  isNamedPipePath,
  mpvIpcOption,
  mpvSocketPath,
  openMpvClock,
  openVlcClock,
  parseMpvIpcLine,
  parseVlcStatusXml,
  resetMpvSocketCounter,
  type ClockEvent,
  type PlaybackClock
} from '../src/utils/mpv-ipc.js'

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function collect(clock: PlaybackClock): ClockEvent[] {
  const events: ClockEvent[] = []
  clock.on(event => {
    events.push(event)
  })
  return events
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const cleanupPaths: string[] = []
const cleanupServers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const close = cleanupServers.pop()
    try {
      await close?.()
    } catch {
      /* ignore */
    }
  }
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop()
    if (!target) continue
    try {
      fs.unlinkSync(target)
    } catch {
      /* already removed (e.g. by clock.close) */
    }
  }
})

let socketSeq = 0
function testSocketPath(): string {
  socketSeq++
  return mpvSocketPath({ pid: process.pid, index: 9000 + socketSeq })
}

interface FakeIpcServer {
  sockets: Socket[]
  commands: Array<Record<string, unknown>>
  raw: string
  close(): Promise<void>
}

function startIpcServer(socketPath: string): Promise<FakeIpcServer> {
  const state: FakeIpcServer = {
    sockets: [],
    commands: [],
    raw: '',
    close: async () => {}
  }
  const server = net.createServer(sock => {
    state.sockets.push(sock)
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      state.raw += chunk
      let newline = state.raw.indexOf('\n')
      while (newline >= 0) {
        const line = state.raw.slice(0, newline)
        state.raw = state.raw.slice(newline + 1)
        try {
          state.commands.push(JSON.parse(line) as Record<string, unknown>)
        } catch {
          /* ignore non-JSON */
        }
        newline = state.raw.indexOf('\n')
      }
    })
    sock.on('error', () => {})
  })
  cleanupPaths.push(socketPath)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      state.close = () =>
        new Promise<void>(done => {
          for (const sock of state.sockets) sock.destroy()
          server.close(() => done())
        })
      cleanupServers.push(state.close)
      resolve(state)
    })
  })
}

function pushLine(sock: Socket | undefined, value: unknown): void {
  assert.ok(sock, 'expected a connected client socket')
  sock.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`)
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

describe('mpv IPC paths and argv options', () => {
  it('builds unique Unix socket paths and Windows named pipes', () => {
    assert.equal(mpvSocketPath({ pid: 4242, platform: 'linux', tmpDir: '/tmp', index: 1 }), '/tmp/torrential-4242-1.sock')
    assert.equal(
      mpvSocketPath({ pid: 4242, platform: 'darwin', tmpDir: '/var/folders/x/T', index: 2 }),
      '/var/folders/x/T/torrential-4242-2.sock'
    )
    assert.equal(
      mpvSocketPath({ pid: 4242, platform: 'win32', index: 3 }),
      '\\\\.\\pipe\\torrential-4242-3'
    )
    resetMpvSocketCounter()
    const first = mpvSocketPath({ pid: 77, platform: 'linux', tmpDir: '/tmp' })
    const second = mpvSocketPath({ pid: 77, platform: 'linux', tmpDir: '/tmp' })
    assert.equal(first, '/tmp/torrential-77-1.sock')
    assert.equal(second, '/tmp/torrential-77-2.sock')
    assert.notEqual(first, second)
  })

  it('detects named pipes', () => {
    assert.equal(isNamedPipePath('\\\\.\\pipe\\torrential-1-1'), true)
    assert.equal(isNamedPipePath('/tmp/torrential-1-1.sock'), false)
    assert.equal(isNamedPipePath('C:\\temp\\x.sock'), false)
  })

  it('only offers the IPC option to mpv and IINA pairings', () => {
    assert.equal(mpvIpcOption({ name: 'mpv', how: 'path' }, '/tmp/a.sock'), '--input-ipc-server=/tmp/a.sock')
    assert.equal(mpvIpcOption({ name: 'iina', how: 'path' }, '/tmp/a.sock'), '--mpv-input-ipc-server=/tmp/a.sock')
    assert.equal(mpvIpcOption({ name: 'IINA' }, '/tmp/a.sock'), '--mpv-input-ipc-server=/tmp/a.sock')
    assert.equal(mpvIpcOption({ name: 'mpv', how: 'custom' }, '/tmp/a.sock'), null)
    assert.equal(mpvIpcOption({ name: 'vlc', how: 'path' }, '/tmp/a.sock'), null)
    assert.equal(mpvIpcOption({ name: 'mpv', how: 'opener' }, '/tmp/a.sock'), null)
    assert.equal(mpvIpcOption(null, '/tmp/a.sock'), null)
    assert.equal(mpvIpcOption({ name: 'mpv' }, ''), null)
  })
})

describe('parseMpvIpcLine', () => {
  it('parses observed time-pos, duration and pause events', () => {
    assert.deepEqual(
      parseMpvIpcLine('{"event":"property-change","id":1,"name":"time-pos","data":12.345}', 500),
      { type: 'position', positionSecs: 12.345, at: 500 }
    )
    assert.deepEqual(
      parseMpvIpcLine('{"event":"property-change","id":2,"name":"duration","data":1420.5}', 501),
      { type: 'duration', durationSecs: 1420.5, at: 501 }
    )
    assert.deepEqual(
      parseMpvIpcLine('{"event":"property-change","id":3,"name":"pause","data":true}', 502),
      { type: 'pause', paused: true, at: 502 }
    )
    assert.deepEqual(
      parseMpvIpcLine('{"event":"property-change","id":3,"name":"pause","data":false}', 503),
      { type: 'pause', paused: false, at: 503 }
    )
  })

  it('parses seek, end-file and shutdown', () => {
    assert.deepEqual(parseMpvIpcLine('{"event":"seek"}', 600), { type: 'seek', positionSecs: null, at: 600 })
    assert.deepEqual(parseMpvIpcLine('{"event":"end-file","reason":"eof"}', 601), { type: 'end', at: 601 })
    assert.deepEqual(parseMpvIpcLine('{"event":"shutdown"}', 602), { type: 'end', at: 602 })
  })

  it('ignores replies, other events, missing values and malformed input', () => {
    assert.equal(parseMpvIpcLine('{"command":["observe_property",1,"time-pos"],"error":"success"}'), null)
    assert.equal(parseMpvIpcLine('{"event":"file-loaded"}'), null)
    assert.equal(parseMpvIpcLine('{"event":"property-change","name":"time-pos","data":null}'), null)
    assert.equal(parseMpvIpcLine('{"event":"property-change","name":"time-pos","data":"12"}'), null)
    assert.equal(parseMpvIpcLine('{"event":"property-change","name":"duration","data":0}'), null)
    assert.equal(parseMpvIpcLine('{"event":"property-change","name":"pause","data":"yes"}'), null)
    assert.equal(parseMpvIpcLine('{"event":"property-change","name":"volume","data":100}'), null)
    assert.equal(parseMpvIpcLine('not json'), null)
    assert.equal(parseMpvIpcLine(''), null)
    assert.equal(parseMpvIpcLine('   '), null)
    assert.equal(parseMpvIpcLine('[1,2,3]'), null)
    assert.equal(parseMpvIpcLine('42'), null)
  })
})

describe('parseVlcStatusXml', () => {
  it('reads time, length and state from VLC status.xml', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="http://code.videolan.org/videolan/vlc">
  <fullscreen>0</fullscreen>
  <time>124</time>
  <length>1420</length>
  <state>playing</state>
  <position>0.0873</position>
</root>`
    assert.deepEqual(parseVlcStatusXml(xml), { positionSecs: 124, durationSecs: 1420, paused: false })
    assert.deepEqual(
      parseVlcStatusXml('<root><time>42</time><length>1420</length><state>paused</state></root>'),
      { positionSecs: 42, durationSecs: 1420, paused: true }
    )
    assert.deepEqual(parseVlcStatusXml('<root><time>3</time><length>0</length><state>stopped</state></root>'), {
      positionSecs: 3,
      durationSecs: null,
      paused: null
    })
    assert.deepEqual(parseVlcStatusXml('<root></root>'), {
      positionSecs: null,
      durationSecs: null,
      paused: null
    })
    assert.deepEqual(parseVlcStatusXml('not xml'), {
      positionSecs: null,
      durationSecs: null,
      paused: null
    })
    assert.deepEqual(parseVlcStatusXml(''), { positionSecs: null, durationSecs: null, paused: null })
  })
})

/* ------------------------------------------------------------------ *
 * mpv clock over a real local socket (no mpv binary needed)
 * ------------------------------------------------------------------ */

describe('mpv clock', { skip: process.platform === 'win32' }, () => {
  it('connects, observes properties, throttles position to ~1 Hz and emits seek', async () => {
    const socketPath = testSocketPath()
    const server = await startIpcServer(socketPath)
    let fakeNow = 10_000
    const clock = openMpvClock(socketPath, {
      now: () => fakeNow,
      throttleMs: MPV_POSITION_THROTTLE_MS,
      retryMinMs: 10,
      retryMaxMs: 20,
      maxRetries: 5
    })
    cleanupServers.push(() => clock.close())
    const all = collect(clock)
    const positions: number[] = []
    const seeks: Array<number | null> = []
    const pauses: boolean[] = []
    let durations = 0
    let ends = 0
    const offPosition = clock.on('position', event => positions.push(event.positionSecs))
    clock.on('seek', event => seeks.push(event.positionSecs))
    clock.on('pause', event => pauses.push(event.paused))
    clock.on('duration', () => {
      durations++
    })
    clock.on('end', () => {
      ends++
    })

    await waitFor(() => clock.snapshot().connected && server.commands.length >= 3, 'mpv connect + observe')
    assert.equal(clock.path, socketPath)
    assert.deepEqual(server.commands.slice(0, 3), [
      { command: ['observe_property', 1, 'time-pos'] },
      { command: ['observe_property', 2, 'duration'] },
      { command: ['observe_property', 3, 'pause'] }
    ])
    assert.deepEqual(all[0], { type: 'status', connected: true, at: 10_000 })

    // mpv pushed events, split across chunks on purpose
    const sock = server.sockets[0]
    assert.ok(sock)
    const payload = [
      '{"event":"property-change","id":2,"name":"duration","data":1420.5}',
      '{"event":"property-change","id":3,"name":"pause","data":false}',
      '{"event":"property-change","id":1,"name":"time-pos","data":10}'
    ].join('\n')
    sock.write(payload.slice(0, 40))
    sock.write(`${payload.slice(40)}\n`)
    await waitFor(() => positions.length === 1 && durations === 1 && pauses.length === 1, 'first events')
    assert.deepEqual(positions, [10])
    assert.equal(clock.snapshot().durationSecs, 1420.5)
    assert.equal(clock.snapshot().paused, false)
    assert.equal(clock.snapshot().positionSecs, 10)

    // +400 ms: mpv pushes again, but the 1 Hz throttle holds this one back
    fakeNow += 400
    pushLine(sock, { event: 'property-change', id: 1, name: 'time-pos', data: 10.4 })
    await delay(40)
    assert.deepEqual(positions, [10])
    assert.equal(clock.snapshot().positionSecs, 10.4)

    // +700 ms more (1100 ms since the last emitted position): emitted
    fakeNow += 700
    pushLine(sock, { event: 'property-change', id: 1, name: 'time-pos', data: 11.1 })
    await waitFor(() => positions.length === 2, 'throttled position')
    assert.deepEqual(positions, [10, 11.1])

    // seek notification: emitted with the last known position, then the next
    // position bypasses the throttle immediately
    fakeNow += 100
    pushLine(sock, { event: 'seek' })
    await waitFor(() => seeks.length === 1, 'seek event')
    assert.deepEqual(seeks, [11.1])
    pushLine(sock, { event: 'property-change', id: 1, name: 'time-pos', data: 64 })
    await waitFor(() => positions.length === 3, 'post-seek position')
    assert.deepEqual(positions, [10, 11.1, 64])
    assert.equal(clock.snapshot().positionSecs, 64)

    // pause toggles and end-of-file
    pushLine(sock, { event: 'property-change', id: 3, name: 'pause', data: true })
    await waitFor(() => pauses.length === 2, 'pause event')
    assert.deepEqual(pauses, [false, true])
    pushLine(sock, { event: 'end-file', reason: 'eof' })
    await waitFor(() => ends === 1, 'end event')

    // seek writes an absolute seek command to mpv
    assert.equal(await clock.seek(42.5), true)
    await waitFor(() => server.commands.some(c => Array.isArray(c.command) && c.command[0] === 'seek'), 'seek command')
    assert.deepEqual(server.commands[server.commands.length - 1], { command: ['seek', 42.5, 'absolute'] })
    assert.equal(await clock.seek(-1), false)
    assert.equal(await clock.seek(Number.NaN), false)

    // unsubscribe stops delivery
    offPosition()
    const count = positions.length
    fakeNow += 5_000
    pushLine(sock, { event: 'property-change', id: 1, name: 'time-pos', data: 65 })
    await delay(40)
    assert.equal(positions.length, count)
    assert.equal(clock.snapshot().positionSecs, 65)

    // close removes the socket file and is idempotent
    await clock.close()
    await clock.close()
    assert.equal(fs.existsSync(socketPath), false)
    assert.equal(clock.snapshot().connected, false)
    assert.equal(await clock.seek(1), false)
    await server.close()
  })

  it('reconnects while mpv starts and after the socket drops', async () => {
    const socketPath = testSocketPath()
    const clock = openMpvClock(socketPath, { retryMinMs: 10, retryMaxMs: 20, maxRetries: 50 })
    cleanupServers.push(() => clock.close())
    const statuses: boolean[] = []
    clock.on('status', event => statuses.push(event.connected))

    // no socket at all yet → clock retries quietly, no throw, no fake position
    await delay(40)
    assert.equal(clock.snapshot().connected, false)
    assert.equal(clock.snapshot().positionSecs, null)

    const server = await startIpcServer(socketPath)
    await waitFor(() => clock.snapshot().connected, 'connect after retry')
    assert.deepEqual(statuses, [true])
    await waitFor(() => server.sockets.length === 1, 'first connection')

    // socket drops (mpv restarting): status false, then reconnect
    server.sockets[0]?.destroy()
    await waitFor(() => statuses.length >= 2 && statuses[1] === false, 'disconnect status')
    await waitFor(() => statuses.length >= 3 && statuses[2] === true, 'reconnect status')
    assert.equal(clock.snapshot().connected, true)
    await waitFor(() => server.sockets.length === 2, 'second connection')
    await clock.close()
    await server.close()
  })

  it('never throws when the socket never appears or the path is empty', async () => {
    const socketPath = testSocketPath()
    const clock = openMpvClock(socketPath, { retryMinMs: 5, retryMaxMs: 10, maxRetries: 2 })
    const events = collect(clock)
    await delay(80)
    assert.equal(clock.snapshot().connected, false)
    assert.equal(clock.snapshot().positionSecs, null)
    assert.equal(clock.snapshot().updatedAt, null)
    assert.equal(events.length, 0)
    assert.equal(await clock.seek(10), false)
    await clock.close()
    assert.equal(fs.existsSync(socketPath), false)

    const empty = openMpvClock('')
    assert.equal(empty.snapshot().connected, false)
    assert.equal(await empty.seek(10), false)
    await empty.close()
  })

  it('gives up quietly after maxRetries', async () => {
    const socketPath = testSocketPath()
    const clock = openMpvClock(socketPath, { retryMinMs: 5, retryMaxMs: 5, maxRetries: 2 })
    await delay(80)
    // still no server → after retries exhausted the clock just stays disconnected
    assert.equal(clock.snapshot().connected, false)
    await clock.close()
  })
})

/* ------------------------------------------------------------------ *
 * VLC clock over a local HTTP fixture (no VLC binary needed)
 * ------------------------------------------------------------------ */

describe('VLC HTTP clock', () => {
  it('polls status.xml with basic auth, emits events, seeks and closes', async () => {
    const requests: Array<{ url: string; auth: string | undefined }> = []
    let statusPolls = 0
    let failing = false
    const server = http.createServer((req, res) => {
      requests.push({ url: req.url ?? '/', auth: req.headers.authorization })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/requests/status.xml') {
        res.writeHead(404)
        res.end()
        return
      }
      if (failing) {
        res.writeHead(503, { 'content-type': 'text/plain' })
        res.end('gone')
        return
      }
      if (url.searchParams.get('command') === 'seek') {
        res.writeHead(200, { 'content-type': 'text/xml' })
        res.end('<root><time>42</time><length>1420</length><state>playing</state></root>')
        return
      }
      statusPolls++
      const states = [
        '<root><time>10</time><length>1420</length><state>playing</state></root>',
        '<root><time>11</time><length>1420</length><state>playing</state></root>',
        '<root><time>42</time><length>1420</length><state>paused</state></root>'
      ]
      const body = states[Math.min(statusPolls - 1, states.length - 1)] ?? states[0]
      res.writeHead(200, { 'content-type': 'text/xml' })
      res.end(body)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanupServers.push(
      () =>
        new Promise<void>(done => {
          server.closeAllConnections()
          server.close(() => done())
        })
    )
    const port = (server.address() as AddressInfo).port

    const clock = openVlcClock({ port, password: 'secret', pollMs: 15, timeoutMs: 500 })
    cleanupServers.push(() => clock.close())
    const events = collect(clock)
    const positions: number[] = []
    clock.on('position', event => positions.push(event.positionSecs))

    await waitFor(() => clock.snapshot().paused === true && clock.snapshot().positionSecs === 42, 'vlc paused state')
    assert.equal(clock.port, port)
    assert.equal(clock.snapshot().connected, true)
    assert.equal(clock.snapshot().durationSecs, 1420)
    assert.deepEqual(positions.slice(0, 3), [10, 11, 42])
    assert.ok(events.some(e => e.type === 'status' && e.connected))
    assert.ok(events.some(e => e.type === 'duration' && e.durationSecs === 1420))
    assert.ok(events.some(e => e.type === 'pause' && e.paused === false))
    assert.ok(events.some(e => e.type === 'pause' && e.paused === true))

    // Basic auth: empty user + password
    const expectedAuth = `Basic ${Buffer.from(':secret').toString('base64')}`
    assert.ok(requests.length > 0)
    assert.ok(requests.every(r => r.auth === expectedAuth))

    // seek → /requests/status.xml?command=seek&val=42
    assert.equal(await clock.seek(42.9), true)
    await waitFor(() => requests.some(r => r.url === '/requests/status.xml?command=seek&val=42'), 'vlc seek')
    assert.equal(await clock.seek(-5), false)

    // VLC goes away → connected false, no throw
    failing = true
    await waitFor(() => clock.snapshot().connected === false, 'vlc disconnected status')
    assert.ok(events.some(e => e.type === 'status' && !e.connected))
    assert.equal(await clock.seek(10), false)

    await clock.close()
    const afterClose = requests.length
    await delay(60)
    assert.equal(requests.length, afterClose)
  })

  it('is inert for an invalid port or when nothing listens', async () => {
    const invalid = openVlcClock({ port: 0, password: 'x' })
    const events = collect(invalid)
    assert.equal(invalid.port, 0)
    assert.equal(await invalid.seek(10), false)
    await invalid.close()
    assert.equal(events.length, 0)

    const dead = openVlcClock({ port: 9, password: 'x', pollMs: 10, timeoutMs: 50 })
    const deadEvents = collect(dead)
    await waitFor(() => deadEvents.some(e => e.type === 'status' && !e.connected), 'vlc failure status')
    assert.equal(dead.snapshot().connected, false)
    assert.equal(dead.snapshot().positionSecs, null)
    assert.equal(await dead.seek(10), false)
    await dead.close()
  })
})
