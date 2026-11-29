import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { findFfmpeg, remuxArgs, remuxPlanFor } from '../src/utils/remux.js'

const SOURCE = 'http://127.0.0.1:8000/webtorrent/' + 'a'.repeat(40) + '/Show.S01E01.mkv'

describe('remuxArgs', () => {
  const args = remuxArgs(SOURCE)

  it('reads the local stream and writes to stdout', () => {
    assert.equal(args[args.indexOf('-i') + 1], SOURCE)
    assert.equal(args[args.length - 1], 'pipe:1')
    assert.equal(args[args.indexOf('-f') + 1], 'mp4')
  })

  it('never re-encodes video', () => {
    assert.equal(args[args.indexOf('-c:v') + 1], 'copy')
    assert.ok(!args.includes('libx264'), 'video must be copied, not transcoded')
  })

  it('normalises audio to AAC stereo (AC3/DTS is what breaks phones)', () => {
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac')
    assert.equal(args[args.indexOf('-ac') + 1], '2')
  })

  it('produces fragmented MP4 so a pipe is playable', () => {
    const flags = args[args.indexOf('-movflags') + 1]
    assert.match(flags, /frag_keyframe/)
    assert.match(flags, /empty_moov/)
  })

  it('drops subtitle and data tracks that cannot travel in this pipe', () => {
    assert.ok(args.includes('-sn'))
    assert.ok(args.includes('-dn'))
  })
})

describe('findFfmpeg', () => {
  it('returns an executable path or null, never a broken string', () => {
    const found = findFfmpeg()
    if (found === null) return
    assert.equal(typeof found, 'string')
    assert.doesNotThrow(() => fs.accessSync(found, fs.constants.X_OK))
  })
})

describe('remuxPlanFor', () => {
  it('needs a source URL', () => {
    assert.equal(remuxPlanFor(null), null)
  })

  it('pairs the ffmpeg binary with its argv when one exists', () => {
    const plan = remuxPlanFor(SOURCE)
    if (findFfmpeg() === null) {
      assert.equal(plan, null)
      return
    }
    assert.ok(plan)
    assert.deepEqual(plan.args, remuxArgs(SOURCE))
  })
})
