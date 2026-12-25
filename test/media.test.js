import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { apply, Config } from '../index.js'

let root, server, methods, dispose, cfg, exec, sent, reply, receipt, attachments, turnSeq
const message = { type: 'message', content: [{ type: 'output_text', text: '测试观察' }] }
const read = {
  type: 'video_read_call',
  execution: 'client',
  video_id: 'clip',
  status: 'completed',
  call_id: 'r',
  start_seconds: 0,
  end_seconds: 1,
  modalities: ['frames', 'audio'],
  compression: 0.05,
  frames: { fps: 2, crop: { x: 0, y: 0, width: 64, height: 64 }, size: { width: 48, height: 48 } },
}
const call = (name, args = {}) => methods.get(name).execute({ file: '素材.mp4', ...args }, exec)

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'sense-'))
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x90:rate=10',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440',
    '-t',
    '3',
    '-c:v',
    'mpeg4',
    '-c:a',
    'aac',
    join(root, '素材.mp4'),
  ])
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, '素材.mp4'),
    '-an',
    '-c:v',
    'copy',
    join(root, 'silent.mp4'),
  ])
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, '素材.mp4'),
    '-vn',
    join(root, 'demo.wav'),
  ])
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=24000:duration=3',
    '-c:a',
    'libmp3lame',
    '-q:a',
    '2',
    '-write_xing',
    '1',
    join(root, 'vbr.mp3'),
  ])
  await symlink(join(root, '..'), join(root, 'outside'))
  await writeFile(join(root, 'bad.mp3'), 'not media')
  server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    sent.push(JSON.parse(data))
    const output = reply(sent.length)
    if (!output) {
      res.writeHead(403)
      res.end('private-explanation')
      return
    }
    res.end(JSON.stringify({ status: 'completed', output, usage: receipt }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.MEDIA_SENSE_STATE_DIR = root
  process.env.MEDIA_SENSE_ENDPOINT = 'http://127.0.0.1:' + server.address().port + '/v1/responses'
  process.env.MEDIA_SENSE_API_KEY = 'not-a-real-key'
})
after(async () => {
  server?.close()
  await rm(root, { recursive: true, force: true })
})
beforeEach(() => {
  turnSeq = 1
  receipt = { input_tokens: 12, output_tokens: 5 }
  attachments = null
  sent = []
  reply = () => [message]
  cfg = Config({
    provider: 'legacy',
    dailyUSD: 100,
    autoUSD: 1,
    mediaRoot: root,
    allowRemote: true,
    allowAdaptive: true,
    maxFrames: 3,
  })
  exec = {
    agent: {
      session: {
        readEvents: async () => [
          { type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
        ],
      },
    },
    signal: new AbortController().signal,
  }
  methods = new Map()
  dispose = undefined
  apply(
    {
      get: (name) => (name === 'attachments' ? attachments : null),
      effect: (f) => {
        const prev = dispose,
          next = f()
        dispose = () => {
          next()
          prev?.()
        }
      },
      tools: { register: (t) => methods.set(t.name, t) },
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: turnSeq }) },
    },
    cfg,
  )
})

test('local probe is free even when uploads disabled', async () => {
  cfg.allowRemote = false
  assert.equal(Config({}).allowRemote.get(), false)
  assert.equal(methods.size, 4)
  assert.equal((await call('media_probe')).width, 160)
  await assert.rejects(call('music_listen'), /allowRemote/)
  assert.equal(sent.length, 0)
})
test('reject paths, nested links, bad media and oversize clips', async () => {
  for (const file of ['../a', '/etc/passwd', 'https://example.org', 'outside', 'bad.mp3'])
    await assert.rejects(call('media_probe', { file }))
  for (const seconds of [-1, 6, Infinity]) await assert.rejects(call('video_watch', { seconds }))
  assert.equal(sent.length, 0)
})
test('WAV duration, no filename or key in body, scoped cache and budget', async () => {
  const args = { file: 'demo.wav', start: 1, seconds: 1, focus: '配器' }
  await call('music_listen', args)
  assert.equal(sent[0].store, false)
  assert.doesNotMatch(JSON.stringify(sent), /demo.wav|not-a-real-key/)
  const wav = Buffer.from(sent[0].input[0].content[1].audio_url.split(',')[1], 'base64')
  assert.equal(wav.length, 48044)
  assert.equal(wav.readUInt32LE(40), 48000)
  assert.equal((await call('music_listen', args)).usage.requests, 0)
  await call('audio_listen', args)
  await assert.rejects(call('music_listen', { ...args, focus: '鼓' }), /预算/)
  turn([])
  assert.equal((await call('music_listen', args)).cached, false)
  assert.equal(sent.length, 3)
})
test('fixed preview includes sampled JPEGs and optional audio', async () => {
  const r = await call('video_watch')
  assert.deepEqual(r.coverage.frames, [0.5, 1.5, 2.5])
  assert.equal(
    sent[0].input[0].content.filter((x) => x.image_url?.startsWith('data:image/jpeg')).length,
    3,
  )
  assert.equal(sent[0].input[0].content.at(-1).type, 'input_audio')
  assert.equal((await call('video_watch', { file: 'silent.mp4' })).coverage.audio.length, 0)
})
test('client stateless replay, metadata, crops, relative timestamps and accounting', async () => {
  reply = (n) =>
    n === 1
      ? [{ type: 'video_metadata_call', execution: 'client', call_id: 'm', video_id: 'clip' }]
      : n === 2
        ? [{ type: 'reasoning', encrypted_content: 'opaque' }, read]
        : [message]
  const r = await call('video_watch', { adaptive: true, start: 1, seconds: 1 })
  assert.equal(sent[0].input[0].content[1].video_id, 'clip')
  assert.equal(sent[1].input.at(-1).output.duration_seconds, 1)
  const replay = sent[2].input
  assert.equal(replay.at(-3).encrypted_content, 'opaque')
  assert.equal(replay.at(-2).compression, 0.05)
  assert.equal(replay.at(-1).output.frames[1].timestamp_seconds, 0.5)
  assert.equal(replay.at(-1).output.audio.start_seconds, 0)
  assert.deepEqual(r.coverage.frames, [1, 1.5])
  assert.equal(r.usage.input_tokens, 36)
})
test('invalid requests disclose no media, prevent fabricated observations', async () => {
  reply = (n) =>
    n === 1
      ? [
          { ...read, start_seconds: -1 },
          { ...read, call_id: 'b', frames: { fps: 8 } },
        ]
      : [message]
  await assert.rejects(call('video_watch', { adaptive: true }), /有效媒体/)
  for (const item of sent[1].input.slice(-2)) assert.equal(typeof item.output, 'string')
})
test('model cannot choose a different file', async () => {
  reply = () => [{ ...read, video_id: 'other' }]
  await assert.rejects(call('video_watch', { adaptive: true }), /标识/)
  assert.equal(sent.length, 1)
})
test('remote errors are redacted, cancellation stops new work', async () => {
  reply = () => null
  await assert.rejects(
    call('audio_listen'),
    (e) => e.message.includes('403') && !e.message.includes('private'),
  )
  dispose()
  await assert.rejects(call('media_probe'), { name: 'AbortError' })
})

test('adaptive opt-in and four-request ceiling', async () => {
  cfg.allowAdaptive = false
  await assert.rejects(call('video_watch', { adaptive: true }), /未开启/)
  assert.equal(sent.length, 0)
  cfg.allowAdaptive = true
  reply = (n) => [
    { type: 'video_metadata_call', execution: 'client', call_id: 'm' + n, video_id: 'clip' },
  ]
  await assert.rejects(call('video_watch', { adaptive: true }), /轮次/)
  assert.equal(sent.length, 4)
})

test('repeat reads share a cumulative frame budget', async () => {
  reply = (n) => (n === 1 ? [read, { ...read, call_id: 'second' }] : [message])
  const r = await call('video_watch', { adaptive: true })
  assert.equal(r.coverage.denied, 1)
  assert.equal(r.coverage.frames.length, 2)
  assert.equal(typeof sent[1].input.at(-1).output, 'string')
})

import { resolveKey, route } from '../lib/route.js'
import { daily, meter } from '../lib/budget.js'
import { command } from '../lib/command.js'
import { readFile, mkdir, copyFile } from 'node:fs/promises'
function turn(content, rpcId = 'web-123', kind = 'user') {
  exec.agent.session = {
    header: { cwd: root },
    readEvents: async (start) => {
      assert.equal(start, 1)
      return [{ type: 'user/message', data: { source: { kind, rpcId }, content } }]
    },
  }
}
test('provider keys stay separate, model override is per modality and HTTP LAN is opt-in', async () => {
  const c = {
    provider: 'openrouter',
    musicModel: 'music',
    audioModel: '',
    videoModel: '',
    defaultModel: '',
  }
  const env = {
    MEDIA_SENSE_API_KEY: 'legacy',
    MEDIA_SENSE_OPENROUTER_KEY: 'or',
    MEDIA_SENSE_MAGPIE_KEY: 'mg',
    MEDIA_SENSE_MAGPIE_ENDPOINT: 'http://192.168.1.10:3425/v1/responses',
  }
  assert.equal(route(c, 'music_listen', env).model, 'music')
  assert.equal(route(c, 'audio_listen', env).model, 'openai/gpt-6.3-astra')
  const orTarget = route(c, 'video_watch', env)
  assert.equal(orTarget.keyName, 'MEDIA_SENSE_OPENROUTER_KEY')
  assert.equal((await resolveKey(undefined, orTarget.keyName, env)).key, 'or')
  await assert.rejects(
    resolveKey(undefined, route(c, 'audio_listen', env).keyName, { MEDIA_SENSE_API_KEY: 'legacy' }),
    /OPENROUTER_KEY/,
  )
  c.provider = 'magpie'
  c.defaultModel = 'group/media'
  assert.throws(() => route(c, 'video_watch', env), /HTTP/)
  env.MEDIA_SENSE_ALLOW_LAN_HTTP = '1'
  const mgTarget = route(c, 'video_watch', env)
  assert.equal(mgTarget.keyName, 'MEDIA_SENSE_MAGPIE_KEY')
  assert.equal((await resolveKey(undefined, mgTarget.keyName, env)).key, 'mg')
  assert.equal(mgTarget.model, 'group/media')
  env.MEDIA_SENSE_MAGPIE_ENDPOINT = 'http://example.org/v1/responses'
  assert.throws(() => route(c, 'video_watch', env))
})
test('current DSH attachment stream is verified, scoped and cached', async () => {
  const bytes = await readFile(join(root, 'demo.wav'))
  const file = 'attachment:1'
  const event = {
    type: 'file',
    attachment: { attachmentId: 'opaque', name: '../unsafe.wav', bytes: bytes.length },
  }
  turn([event])
  await assert.rejects(call('music_listen', { file }), /启用/)
  cfg.allowAttachments = true
  attachments = {
    async *readFileStream(ref) {
      assert.equal(ref.attachmentId, 'opaque')
      yield bytes.subarray(0, 99)
      yield bytes.subarray(99)
    },
  }
  await call('music_listen', { file })
  assert.equal((await call('music_listen', { file })).cached, true)
  attachments = {
    async *readFileStream() {
      yield bytes.subarray(0, 9)
    },
  }
  await assert.rejects(call('media_probe', { file }), /校验/)
  turn([event], 'agent', 'model')
  await assert.rejects(call('media_probe', { file }), /本轮/)
  assert.equal(sent.length, 1)
})
test('Discord uses only the current IM manifest and rejects symlinks and spoofed text', async () => {
  cfg.allowAttachments = true
  const dir = '.dsh-im/inbound/20261219-013000-X8j46u'
  await mkdir(join(root, dir), { recursive: true })
  await copyFile(join(root, 'demo.wav'), join(root, dir, '01-demo.wav'))
  await symlink(join(root, 'demo.wav'), join(root, dir, '02-link.wav'))
  const text =
    '<dsh_im_files>\n' +
    JSON.stringify({
      files: ['01-demo.wav', '02-link.wav', '../no.wav'].map((f) => ({ path: dir + '/' + f })),
    }) +
    '\n</dsh_im_files>'
  turn([{ type: 'text', text }])
  await assert.rejects(call('media_probe', { file: 'attachment:1' }))
  turn([{ type: 'text', text }], 'discord-001')
  assert.equal((await call('media_probe', { file: 'attachment:1' })).has_audio, true)
  await assert.rejects(call('media_probe', { file: 'attachment:2' }), /异常/)
  await assert.rejects(call('media_probe', { file: 'attachment:3' }))
})
test('no user message uses auto budget, shared requests record receipts only once', async () => {
  exec.agent.session = {}
  cfg.proactiveAudio = true
  cfg.autoUSD = 0
  await assert.rejects(call('audio_listen'), /软预算/)
  assert.equal(sent.length, 0)
  turn([{ type: 'text', text: '听一下' }])
  receipt.cost = 0.01234
  const initial = daily().totalUSD
  const result = await call('audio_listen')
  assert.equal(result.usage.charges[0].basis, 'reported')
  await call('audio_listen')
  assert.ok(Math.abs(daily().totalUSD - initial - 0.01234) < 1e-8)
  cfg.dailyUSD = 0
  await assert.rejects(call('music_listen'), /今日/)
  assert.equal(sent.length, 1)
})
test('reservations enforce daily limits across requests, estimates and missing receipts are distinct', () => {
  const c = {
    inputRate: 8,
    outputRate: 40,
    provider: 'legacy',
    sharedUSD: 0.2,
    maxOutput: 768,
    dailyUSD: daily().totalUSD + 0.05,
  }
  const mock = {
    coverage: { frames: [] },
    plan: { focus: '', seconds: 1 },
    round: 0,
    hasAudio: true,
  }
  const settle = meter(c, 'shared', 'x').before(mock)
  assert.throws(() => meter(c, 'shared', 'x').before(mock), /今日/)
  assert.equal(settle({ input_tokens: 5, output_tokens: 1 }).basis, 'estimated')
  assert.equal(meter(c, 'shared', 'x').before(mock)({}).basis, 'pending')
})
test('all three synthetic checks exercise a local Responses endpoint', async () => {
  const current = () =>
    Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, v?.get ? v.get() : v]))
  const cmd = command(current, () => exec.signal)
  const run = (rawInput) => cmd.handler({ rawInput, signal: exec.signal })
  for (const type of ['audio', 'mixed']) assert.equal((await run('test ' + type)).kind, 'success')
  reply = (n) => (n === 3 ? [read] : [message])
  const res = await run('test adaptive')
  assert.equal(res.kind, 'success', res.text)
  assert.equal(sent.length, 4)
  assert.match((await run('usage')).text, /UTC\+8/)
})
test('automatic preview fits default allowance and samples fewer frames', async () => {
  exec.agent.session = {}
  cfg.proactiveVideo = true
  cfg.autoUSD = 0.05
  const r = await call('video_watch')
  assert.equal(r.coverage.frames.length, 2)
  assert.equal(r.usage.requests, 1)
})

import { contextOf } from '../lib/source.js'
import { metadata } from '../lib/media.js'
import { share } from '../lib/flight.js'

test('rc.5 indexed events and snapshot fallback isolate the current turn', async () => {
  const events = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
    { type: 'turn/start' },
    { type: 'user/message', data: { source: { kind: 'notice' }, content: [] } },
  ]
  const session = { seq: events.length, eventAt: (i) => events[i] }
  assert.equal((await contextOf(session, 1)).origin, 'auto')
  const ref = { attachmentId: 'a', bytes: 1 }
  events.push({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] },
  })
  session.seq++
  for (const old of [session, { snapshotEvents: (start) => events.slice(start) }])
    assert.deepEqual(await contextOf(old, 1), { origin: 'shared', files: [{ ref }] })
  exec.agent.session = session
  cfg.autoUSD = 0
  assert.equal((await call('music_listen')).coverage.audio.length, 1)
})
test('probe falls back to durations and rates, ignores artwork and malformed rates', () => {
  const audio = { codec_type: 'audio', duration: '2.5' }
  const video = {
    codec_type: 'video',
    duration: '1',
    r_frame_rate: '30000/1001',
    width: 40,
    height: 90,
  }
  const data = {
    format: { duration: 'N/A' },
    streams: [
      { codec_type: 'video', duration: '300', disposition: { attached_pic: 1 } },
      audio,
      video,
    ],
  }
  assert.equal(metadata(data).meta.duration_seconds, 2.5)
  assert.equal(metadata(data).meta.source_fps, 30000 / 1001)
  video.avg_frame_rate = '0/0'
  video.r_frame_rate = 'N/A'
  assert.equal(metadata(data).meta.source_fps, 0)
  assert.throws(() => metadata({ streams: [{ codec_type: 'audio' }] }), /时长/)
})
test('proactive notice, unknown turns and excluded presets cannot upload', async () => {
  turn([], 'timer', 'notice')
  for (const tool of ['music_listen', 'audio_listen', 'video_watch'])
    await assert.rejects(call(tool), /主动/)
  cfg.proactiveMusic = true
  await call('music_listen')
  await assert.rejects(call('audio_listen'), /主动/)
  cfg.proactiveProbe = false
  await assert.rejects(call('media_probe'), /主动/)
  turn([])
  exec.agent.session.header.origin = 'subagent'
  await assert.rejects(call('media_probe'), /子代理/)
  exec.agent.session.header = { agentPreset: 'reflection' }
  cfg.excludePresets = 'coding, reflection'
  await assert.rejects(call('music_listen'), /预设/)
  assert.equal(sent.length, 1)
})
test('same-turn duplicates share one paid request even at a one-call limit', async () => {
  cfg.maxCallsPerTurn = 1
  const results = await Promise.all([call('music_listen'), call('music_listen')])
  assert.equal(sent.length, 1)
  assert.equal(
    results.reduce((n, r) => n + r.usage.requests, 0),
    1,
  )
  await assert.rejects(call('audio_listen'), /预算/)
})
test('one cancelled waiter does not cancel others, failures do not poison retry', async () => {
  const map = new Map(),
    a = new AbortController(),
    b = new AbortController()
  const gate = Promise.withResolvers()
  const first = share(map, 'x', a.signal, async (signal) => {
    await gate.promise
    signal.throwIfAborted()
    return { observations: 'ok' }
  })
  const next = share(map, 'x', b.signal, () => assert.fail())
  a.abort()
  gate.resolve()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal((await next).observations, 'ok')
  assert.equal(map.size, 0)
  await assert.rejects(
    share(map, 'x', b.signal, async () => {
      throw Error('bad')
    }),
  )
  assert.equal(await share(map, 'x', b.signal, async () => 1), 1)
})
test('live registration, PTC subset and 0.2 when predicate', async () => {
  const active = new Map(),
    listeners = {}
  cfg.allowRemote = false
  apply(
    {
      on: (k, f) => (listeners[k] = f),
      effect: (f) => f(),
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) },
      tools: {
        resolve() {},
        register(def, opt) {
          active.set(def.name, { def, opt })
          return () => active.delete(def.name)
        },
      },
    },
    cfg,
  )
  assert.deepEqual([...active.keys()], ['media_probe'])
  cfg.allowRemote = true
  listeners['loader/volatile-update']()
  assert.equal(active.size, 4)
  for (const { def } of active.values())
    assert.doesNotMatch(JSON.stringify(def.parameters), /minimum|maxLength/)
  const { opt } = active.get('video_watch')
  assert.equal(await opt.when(exec), true)
  turn([], 'timer', 'notice')
  assert.equal(await opt.when(exec), false)
  cfg.allowRemote = false
  listeners['loader/volatile-update']()
  assert.equal(active.size, 1)
})
test('0.3 scoped masks are applied and released on configuration and disposal', () => {
  const listeners = {},
    agent = {
      session: { header: { agentPreset: 'reflection' } },
      ctx: {
        tools: {
          restrict({ deny }) {
            hidden = deny
            return () => (hidden = [])
          },
        },
      },
    }
  let hidden = []
  cfg.excludePresets = 'reflection'
  apply(
    {
      on: (k, f) => (listeners[k] = f),
      effect: (f) => f(),
      agents: { list: () => [agent] },
      tools: { register: () => () => {} },
    },
    cfg,
  )
  assert.equal(hidden.length, 4)
  cfg.excludePresets = ''
  listeners['loader/volatile-update']()
  assert.equal(hidden.length, 0)
  agent.session.header.origin = 'subagent'
  listeners['agent/created']({ agent })
  assert.equal(hidden.length, 4)
  listeners['agent/disposed']({ agent })
  assert.equal(hidden.length, 0)
})

import { afterEach } from 'node:test'
import { chmod } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns/promises'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { inspect, pin, tracks, networkSource } from '../lib/network.js'

afterEach(() => dispose?.())

test('platform metadata does not infer video from an omitted audio-only vcodec', async (t) => {
  const info = {
    duration: 3,
    formats: [
      {
        protocol: 'https',
        url: 'https://cdn.youtube.com/audio',
        acodec: 'aac',
      },
    ],
  }
  const binary = join(root, 'yt-dlp')
  await writeFile(binary, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify(info)) + ')')
  await chmod(binary, 0o700)
  const old = process.env.PATH
  process.env.PATH = root + ':' + old
  t.after(() => {
    process.env.PATH = old
  })
  const result = await inspect(
    { platform: 'youtube', url: 'https://www.youtube.com/watch?v=fixture' },
    root,
    AbortSignal.timeout(5000),
  )
  assert.equal(result.meta.has_audio, true)
  assert.equal(result.meta.has_video, false)
})

test('IM path must match the current manifest; scoped id survives removal of the staged file', async () => {
  const dir = '.dsh-im/inbound/20261219-021500-TFRD45'
  const file = dir + '/01-track.wav'
  await mkdir(join(root, dir), { recursive: true })
  await copyFile(join(root, 'demo.wav'), join(root, file))
  const text =
    '<dsh_im_files>\n' + JSON.stringify({ files: [{ path: file }] }) + '\n</dsh_im_files>'
  turn([{ type: 'text', text }], 'discord-123')
  cfg.mediaRoot = root
  await assert.rejects(call('media_probe', { file }), /启用/)
  cfg.allowAttachments = true
  await assert.rejects(call('media_probe', { file: './' + file }), /本轮/)
  await assert.rejects(call('media_probe', { file: dir + '/02-track.wav' }), /本轮/)
  cfg.mediaRoot = ''
  await assert.rejects(call('media_probe', { file: 'track.wav' }), /attachment:1/)
  const first = await call('audio_listen', { file, seconds: 1 })
  assert.equal(first.media_id, (await call('media_probe', { file: 'attachment:1' })).media_id)
  await rm(join(root, file))
  const session = exec.agent.session
  session.readEvents = async () => [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
  ]
  await assert.rejects(call('media_probe', { file }), /本轮/)
  const resume = { file: first.media_id, resume: true }
  const next = await call('audio_listen', resume)
  assert.equal(next.start, 1)
  assert.equal(next.completed, true)
  assert.equal(sent.length, 2)
  assert.match(JSON.stringify(sent[1]), /previous_observation/)
  cfg.allowAttachments = false
  await assert.rejects(call('media_probe', resume), /启用/)
  cfg.allowAttachments = true
  session.header.agentPreset = 'other'
  await assert.rejects(call('media_probe', resume), /过期/)
  turn([])
  await assert.rejects(call('media_probe', resume), /过期/)
})

test('resume fills gaps, replay does not double count, viewing only reports sampled windows', async () => {
  cfg.maxCallsPerTurn = 6
  const first = await call('music_listen', { start: 1, seconds: 1 })
  const file = first.media_id
  assert.equal(first.next_start, 0)
  const next = await call('music_listen', { file, resume: true })
  assert.equal(next.seconds, 1)
  assert.equal(next.next_start, 2)
  const replay = await call('music_listen', { file, start: 1, seconds: 1 })
  assert.equal(replay.cached, true)
  assert.deepEqual(replay.covered_audio, [[0, 2]])
  const final = await call('music_listen', { file, resume: true })
  assert.equal(final.completed, true)
  assert.equal((await call('music_listen', { file, resume: true })).usage.requests, 0)
  const watched = await call('video_watch', { file, seconds: 1 })
  assert.equal(watched.next_start, 1)
  assert.equal(watched.completed, false)
  const end = await call('video_watch', { file, resume: true })
  assert.equal(end.sampling_complete, true)
  assert.equal(end.completed, false)
  assert.equal(end.frame_count, 6)
  assert.equal(sent.length, 5)
})

test('complete stops on per-media soft budget or per-turn cap and preserves progress', async () => {
  cfg.maxAudioSeconds = 1
  cfg.mediaUSD = 0.05
  receipt.cost = 0.03
  const first = await call('audio_listen', { complete: true })
  assert.match(first.stopped, /累计/)
  assert.equal(first.next_start, 1)
  assert.equal(sent.length, 1)
  assert.equal(first.media_usd, 0.03)
  turn([])
  cfg.mediaUSD = 1
  const second = await call('audio_listen', { complete: true })
  assert.equal(second.next_start, 2)
  assert.equal(second.usage.requests, 2)
  assert.equal(second.completed, false)
  assert.match(second.stopped, /分段/)
  assert.equal(sent.length, 3)
})

test('complete accepts an undecodable VBR container tail below the clip minimum', async () => {
  cfg.maxAudioSeconds = 10
  cfg.maxCallsPerTurn = 2
  const result = await call('music_listen', { file: 'vbr.mp3', complete: true })
  assert.equal(result.completed, true)
  assert.equal(result.remaining_seconds, 0)
  assert.deepEqual(result.covered_audio, [[0, 3]])
  assert.equal(result.usage.requests, 1)
  assert.equal(sent.length, 1)
})

test('failed analysis does not advance progress or release a pending reservation', async () => {
  cfg.mediaUSD = 0.05
  reply = () => null
  await assert.rejects(call('music_listen', { seconds: 1 }), /403/)
  const result = await call('media_probe')
  assert.deepEqual(result.covered_audio, [])
  assert.ok(result.media_usd > 0)
  await assert.rejects(call('music_listen', { file: result.media_id, resume: true }), /累计/)
  assert.equal(sent.length, 1)
})

test('public DNS pinning rejects all mixed, private, loopback and reserved answers', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '100.64.1.2',
    '172.19.1.1',
    '192.168.1.1',
    '169.254.169.254',
    '::1',
    '198.18.0.1',
    '224.0.0.1',
  ])
    await assert.rejects(pin('cdn.example.org', async () => ['8.8.8.8', ip]))
  assert.equal(await pin('cdn.example.org', async () => ['8.8.8.8']), '8.8.8.8')
  const opt = { proactiveNetwork: true, mediaHosts: 'cdn.example.org,127.0.0.1' }
  for (const url of [
    'file:///etc/passwd',
    'http://127.1/',
    'https://a:b@cdn.example.org/x',
    'http://cdn.example.org:8080',
    'https://cdn.example.org.evil/x',
  ])
    assert.throws(() => networkSource(url, opt, { origin: 'auto' }))
  assert.throws(() => tracks({ is_live: true }, 'youtube', true))
  assert.deepEqual(
    tracks(
      { formats: [{ url: 'https://malicious.example/b', protocol: 'https', acodec: 'aac' }] },
      'youtube',
      true,
    ),
    [],
  )
})

test('Bilibili share URLs remove tracking parameters while preserving playback position', () => {
  const raw =
    'https://www.bilibili.com/video/BVtest?p=2&spm_id_from=333&vd_source=secret&t=37&foo=keep&share_session_id=session'
  const options = {
    allowNetwork: true,
    proactiveNetwork: false,
    mediaHosts: 'www.bilibili.com',
  }
  const source = networkSource(raw, options, { origin: 'user', urls: new Set([raw]) })
  assert.equal(source.platform, 'bilibili')
  assert.equal(source.url, 'https://www.bilibili.com/video/BVtest?p=2&t=37&foo=keep')
  assert.doesNotMatch(source.url, /spm_id_from|vd_source|share_session_id/)
  const crossPlatform = networkSource(
    raw,
    {
      allowNetwork: true,
      proactiveNetwork: false,
      mediaHosts: 'www.bilibili.com,www.youtube.com,txl5.nexitech.cn',
    },
    { origin: 'user', urls: new Set([raw]) },
  )
  assert.deepEqual(crossPlatform.extraHosts, ['txl5.nexitech.cn'])
  assert.throws(
    () => networkSource(source.url, options, { origin: 'user', urls: new Set([raw]) }),
    /本轮/,
  )
})

test('Fake-IP answers explain the Stash or Clash remediation and expose no address', async () => {
  await assert.rejects(
    pin('cdn.example.org', async () => ['8.8.8.8', '198.19.42.7']),
    (error) => {
      assert.equal(error.stage, 'dns')
      assert.equal(error.code, 'FAKE_IP')
      assert.equal(error.host, 'cdn.example.org')
      assert.match(error.message, /Fake-IP/)
      assert.match(error.message, /Stash|Clash/)
      assert.doesNotMatch(error.message, /198\.19\.42\.7/)
      return true
    },
  )
})

test('network failures retain a safe phase, domain and reason', async () => {
  await assert.rejects(
    pin('media.example.org', async () => {
      throw Error('ENOTFOUND media.example.org')
    }),
    (error) => {
      assert.equal(error.stage, 'dns')
      assert.equal(error.code, 'DNS')
      assert.equal(error.host, 'media.example.org')
      assert.match(error.message, /DNS 解析阶段失败（media\.example\.org）/)
      assert.match(error.message, /DNS 查询失败/)
      assert.doesNotMatch(error.message, /ENOTFOUND/)
      return true
    },
  )
  const raw = 'https://unlisted.example.org/media'
  assert.throws(
    () =>
      networkSource(
        raw,
        { allowNetwork: true, proactiveNetwork: false, mediaHosts: 'www.bilibili.com' },
        { origin: 'user', urls: new Set([raw]) },
      ),
    (error) => {
      assert.equal(error.stage, 'entry')
      assert.equal(error.code, 'POLICY')
      assert.match(error.message, /入口校验阶段失败（unlisted\.example\.org）/)
      assert.match(error.message, /允许范围/)
      return true
    },
  )
})

test('HTTPS downgrade during a direct download is reported as a redirect failure', async (t) => {
  const raw = 'https://public.test/downgrade'
  cfg.allowNetwork = true
  cfg.mediaHosts = 'public.test'
  wire(t, (u) =>
    u.pathname === '/downgrade'
      ? { status: 302, headers: { location: 'http://public.test/final' } }
      : { body: ['unreachable'] },
  )
  turn([{ type: 'text', text: raw }])
  await assert.rejects(call('media_probe', { file: raw }), (error) => {
    assert.equal(error.stage, 'download_redirect')
    assert.equal(error.code, 'DOWNGRADE')
    assert.match(error.message, /下载跳转阶段失败/)
    assert.match(error.message, /HTTPS 降级/)
    return true
  })
})

test('b23 short links accepting a 200 landing response still reach yt-dlp safely', async (t) => {
  cfg.allowNetwork = true
  cfg.proactiveNetwork = true
  cfg.mediaHosts = 'b23.tv'
  const source = networkSource(
    'https://b23.tv/demo?share_session_id=secret',
    cfg,
    { origin: 'auto' },
  )
  const requested = []
  wire(t, (u) => {
    requested.push(u.href)
    return { status: 200, body: ['landing page'] }
  })
  const info = {
    duration: 3,
    title: 'Short fixture',
    formats: [
      {
        protocol: 'https',
        url: 'https://cdn.bilivideo.com/song?token=keep',
        acodec: 'aac',
        vcodec: 'none',
      },
    ],
  }
  const binary = join(root, 'yt-dlp')
  await writeFile(binary, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify(info)) + ')')
  await chmod(binary, 0o700)
  const old = process.env.PATH
  process.env.PATH = root + ':' + old
  t.after(() => {
    process.env.PATH = old
  })
  const result = await inspect(source, root, AbortSignal.timeout(5000))
  assert.equal(result.meta.title, 'Short fixture')
  assert.deepEqual(requested, ['https://b23.tv/demo'])
})

test('platform media redirects allow public HTTPS CDN hops without weakening SSRF checks', async (t) => {
  const { acquire } = await import('../lib/network.js')
  const dir = await mkdtemp(join(root, 'pcdn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bytes = await readFile(join(root, 'demo.wav'))
  const makeInfo = (url = 'https://cdn.bilivideo.com/audio', protocol = 'https') => ({
    data: {
      formats: [
        {
          protocol,
          url,
          acodec: 'pcm_s16le',
          vcodec: 'none',
        },
      ],
    },
  })
  let target = 'https://zz12.yirujs.com/audio'
  wire(t, (u) =>
    u.hostname === 'cdn.bilivideo.com'
      ? { status: 302, headers: { location: target } }
      : { body: [bytes] },
  )
  const raw = 'https://www.bilibili.com/video/BVtest'
  const baseSource = networkSource(
    raw,
    { allowNetwork: true, proactiveNetwork: false, mediaHosts: 'www.bilibili.com' },
    { origin: 'user', urls: new Set([raw]) },
  )
  assert.deepEqual(baseSource.extraHosts, [])

  // Dynamic public HTTPS CDN redirect succeeds without listing the ephemeral host in mediaHosts.
  await acquire(baseSource, makeInfo(), dir, true, bytes.length + 1, AbortSignal.timeout(5000))
  assert.deepEqual(await readFile(join(dir, 'clip')), bytes)

  // Private IP target on dynamic redirect is still blocked by DNS pinning.
  target = 'https://private.test/audio'
  await assert.rejects(
    acquire(baseSource, makeInfo(), dir, true, bytes.length + 1, AbortSignal.timeout(5000)),
    (error) => {
      assert.equal(error.stage, 'download_redirect')
      assert.equal(error.code, 'DNS_POLICY')
      return true
    },
  )

  // Non-HTTPS external CDN hop is rejected even when the initial platform track used HTTP.
  target = 'http://zz12.yirujs.com/audio'
  await assert.rejects(
    acquire(
      baseSource,
      makeInfo('http://cdn.bilivideo.com/audio', 'http'),
      dir,
      true,
      bytes.length + 1,
      AbortSignal.timeout(5000),
    ),
    (error) => {
      assert.equal(error.stage, 'download_redirect')
      assert.equal(error.code, 'HTTPS_REQUIRED')
      return true
    },
  )

  // Non-default port on external CDN hop is rejected.
  target = 'https://zz12.yirujs.com:8443/audio'
  await assert.rejects(
    acquire(baseSource, makeInfo(), dir, true, bytes.length + 1, AbortSignal.timeout(5000)),
    /下载跳转阶段失败/,
  )

  // Track entry URLs still require platform domains or explicit extraHosts.
  const configured = networkSource(
    raw,
    { allowNetwork: true, proactiveNetwork: false, mediaHosts: 'www.bilibili.com,txl5.nexitech.cn' },
    { origin: 'user', urls: new Set([raw]) },
  )
  assert.equal(
    tracks(
      { formats: [{ ...makeInfo().data.formats[0], url: 'https://txl5.nexitech.cn/audio' }] },
      'bilibili',
      true,
      [],
    ).length,
    0,
  )
  assert.equal(
    tracks(
      { formats: [{ ...makeInfo().data.formats[0], url: 'https://txl5.nexitech.cn/audio' }] },
      'bilibili',
      true,
      configured.extraHosts,
    ).length,
    1,
  )
})

test('acquire falls back to alternate platform tracks when the first mirror fails', async (t) => {
  const { acquire } = await import('../lib/network.js')
  const dir = await mkdtemp(join(root, 'fallback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bytes = await readFile(join(root, 'demo.wav'))
  const info = {
    data: {
      formats: [
        {
          protocol: 'https',
          url: 'https://estgcos.bilivideo.com/audio-direct',
          acodec: 'pcm_s16le',
          vcodec: 'none',
        },
        {
          protocol: 'https',
          url: 'https://mirrorhw.bilivideo.com/audio-pcdn',
          acodec: 'pcm_s16le',
          vcodec: 'none',
        },
      ],
    },
  }
  const seen = []
  wire(t, (u) => {
    seen.push(u.hostname)
    if (u.hostname === 'mirrorhw.bilivideo.com')
      return { status: 302, headers: { location: 'https://private.test/audio' } }
    return { body: [bytes] }
  })
  const raw = 'https://www.bilibili.com/video/BVtest'
  const source = networkSource(
    raw,
    { allowNetwork: true, proactiveNetwork: false, mediaHosts: 'www.bilibili.com' },
    { origin: 'user', urls: new Set([raw]) },
  )
  await acquire(source, info, dir, true, bytes.length + 1, AbortSignal.timeout(5000))
  assert.deepEqual(seen, ['mirrorhw.bilivideo.com', 'estgcos.bilivideo.com'])
  assert.deepEqual(await readFile(join(dir, 'clip')), bytes)

  // Alternate tracks share a single cumulative download quota across fallback attempts.
  const dir2 = await mkdtemp(join(root, 'fallback-quota-'))
  t.after(() => rm(dir2, { recursive: true, force: true }))
  const partial = Buffer.alloc(64, 1)
  const splitInfo = {
    data: {
      formats: [
        {
          protocol: 'https',
          url: 'https://estgcos.bilivideo.com/audio-part',
          acodec: 'pcm_s16le',
          vcodec: 'none',
        },
        {
          protocol: 'https',
          url: 'https://mirrorhw.bilivideo.com/audio-fail',
          acodec: 'pcm_s16le',
          vcodec: 'none',
        },
        {
          protocol: 'https',
          url: 'https://cdn.bilivideo.com/video-ok',
          acodec: 'none',
          vcodec: 'avc1',
          height: 360,
        },
      ],
    },
  }
  wire(t, (u) => {
    if (u.hostname === 'mirrorhw.bilivideo.com') return { status: 502 }
    return { body: [partial] }
  })
  // First plan downloads video (64 bytes) then fails on mirrorhw (502);
  // fallback plan needs video (64) + audio (64) = 128 more bytes, exceeding limit 160.
  await assert.rejects(
    acquire(source, splitInfo, dir2, false, 160, AbortSignal.timeout(5000)),
    /下载超出限制/,
  )
})

// Replace only the wire and DNS in these tests. Exercise the URL policy,
// redirects, streamed limits, decoder, session and Responses transport.
function wire(t, route) {
  t.mock.method(dns, 'resolve4', async (host) =>
    host === 'private.test' ? ['192.168.1.1'] : ['8.8.8.8'],
  )
  const get = (u, options) => {
    options.lookup(u.hostname, {}, (err, address) => {
      assert.ifError(err)
      assert.equal(address, '8.8.8.8')
    })
    const req = new EventEmitter()
    req.setTimeout = () => {}
    req.destroy = () => {}
    const { status = 200, headers = {}, body = [] } = route(u)
    queueMicrotask(() =>
      req.emit('response', Object.assign(Readable.from(body), { headers, statusCode: status })),
    )
    return req
  }
  t.mock.method(http, 'get', get)
  t.mock.method(https, 'get', get)
}
test('links require authorization and a current user message; validate each redirect and actual bytes', async (t) => {
  const file = 'https://public.test/demo'
  cfg.mediaHosts = 'public.test,private.test'
  const bytes = await readFile(join(root, 'demo.wav'))
  let count = 0
  wire(t, (u) => {
    count++
    if (u.pathname === '/private')
      return { status: 302, headers: { location: 'https://private.test/x' } }
    if (u.pathname === '/other')
      return { status: 302, headers: { location: 'https://other.test/x' } }
    if (u.pathname === '/big') return { body: [Buffer.alloc(1024 ** 2), Buffer.alloc(16)] }
    return { body: [bytes] }
  })
  turn([{ type: 'text', text: file }])
  await assert.rejects(call('media_probe', { file }), /未开启/)
  cfg.allowNetwork = true
  await assert.rejects(call('media_probe', { file: file + '?x' }), /本轮/)
  assert.equal(count, 0)
  cfg.maxDownloadMiB = 1
  for (const part of ['private', 'other', 'big']) {
    const link = 'https://public.test/' + part
    turn([{ type: 'text', text: link }])
    await assert.rejects(call('media_probe', { file: link }), /范围|超出/)
  }
  assert.equal(count, 3)
  turn([{ type: 'text', text: file }])
  cfg.allowRemote = false
  const result = await call('media_probe', { file })
  assert.equal(result.has_audio, true)
  assert.equal(sent.length, 0)
  await call('media_probe', { file: result.media_id })
  assert.equal(count, 4)
  turn([], 'timer', 'notice')
  await assert.rejects(call('media_probe', { file }), /未开启/)
  cfg.proactiveNetwork = true
  await call('media_probe', { file })
  assert.equal(count, 5)
})

test('eight-minute platform share: metadata, 300s then 180s across turns with one audio download', async (t) => {
  const url = 'https://b23.tv/demo'
  const dest = join(root, 'long.wav')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=8000:duration=480',
    dest,
  ])
  const body = [await readFile(dest)]
  const requested = []
  wire(t, (u) => {
    requested.push(u.href)
    if (u.hostname === 'b23.tv')
      return { status: 302, headers: { location: 'https://www.bilibili.com/video/BVtest' } }
    return { body }
  })
  const info = {
    duration: 480,
    title: 'Fixture',
    formats: [
      {
        protocol: 'https',
        url: 'https://cdn.bilivideo.com/song?token=redact',
        acodec: 'aac',
        vcodec: 'none',
      },
      {
        protocol: 'https',
        url: 'https://cdn.bilivideo.com/video',
        acodec: 'aac',
        vcodec: 'h264',
        height: 360,
      },
    ],
  }
  const binary = join(root, 'yt-dlp')
  await writeFile(
    binary,
    '#!/usr/bin/env node\nif(!process.argv.includes("--proxy")||!process.argv.includes("--skip-download")||process.env.MEDIA_SENSE_API_KEY)process.exit(1)\nconsole.log(' +
      JSON.stringify(JSON.stringify(info)) +
      ')',
  )
  await chmod(binary, 0o700)
  const old = process.env.PATH
  process.env.PATH = root + ':' + old
  t.after(() => {
    process.env.PATH = old
  })
  turn([{ type: 'text', text: '听听这首歌！' + url }])
  cfg.allowNetwork = true
  const peek = await call('media_probe', { file: url })
  assert.equal(peek.duration_seconds, 480)
  assert.deepEqual(requested, [url])
  const file = peek.media_id
  const first = await call('music_listen', { file })
  assert.equal(first.next_start, 300)
  assert.equal(first.remaining_seconds, 180)
  turnSeq = 12
  cfg.maxCallsPerTurn = 1
  exec.agent.session.readEvents = async (start) => {
    assert.equal(start, turnSeq)
    return [
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
      },
    ]
  }
  const end = await call('music_listen', { file, resume: true })
  assert.equal(end.start, 300)
  assert.equal(end.seconds, 180)
  assert.equal(end.completed, true)
  assert.deepEqual(end.covered_audio, [[0, 480]])
  assert.deepEqual(requested, [url, info.formats[0].url])
  assert.equal(sent.length, 2)
  for (const [i, len] of [300, 180].entries()) {
    const content = sent[i].input[0].content
    assert.doesNotMatch(content[0].text, /b23|bilivideo|redact/)
    assert.equal(Buffer.from(content[1].audio_url.split(',')[1], 'base64').length, len * 48000 + 44)
  }
})

test('complete can finish two pieces, returns both receipts and does not replay the first piece', async () => {
  cfg.maxAudioSeconds = 2
  const result = await call('music_listen', { complete: true })
  assert.equal(result.completed, true)
  assert.equal(result.usage.requests, 2)
  assert.equal(result.usage.charges.length, 2)
  assert.deepEqual(
    result.segments.map((p) => p.start),
    [0, 2],
  )
  assert.equal(result.remaining_seconds, 0)
  assert.equal(
    (await call('music_listen', { file: result.media_id, complete: true })).usage.requests,
    0,
  )
  assert.equal(sent.length, 2)
})
test('IDs expire, are revoked on dispose, and detect replaced source files', async (t) => {
  const name = 'changed.wav'
  await copyFile(join(root, 'demo.wav'), join(root, name))
  const first = await call('media_probe', { file: name })
  await copyFile(join(root, '素材.mp4'), join(root, name))
  await assert.rejects(call('media_probe', { file: first.media_id }), /变化/)
  const current = await call('media_probe', { file: name })
  const now = Date.now()
  const time = t.mock.method(Date, 'now', () => now + 31 * 60000)
  await assert.rejects(call('media_probe', { file: current.media_id }), /过期/)
  time.mock.restore()
  const last = await call('media_probe')
  dispose()
  await assert.rejects(call('media_probe', { file: last.media_id }), { name: 'AbortError' })
})

test('temporary CONNECT proxy blocks non-platform destinations and private DNS answers', async (t) => {
  const { withProxy } = await import('../lib/network.js')
  const { once } = await import('node:events')
  const { connect } = await import('node:net')
  const lookups = []
  t.mock.method(dns, 'resolve4', async (name) => {
    lookups.push(name)
    return ['127.0.0.1']
  })
  await withProxy('youtube', AbortSignal.timeout(3000), async (url) => {
    for (const dest of [
      'example.org:443',
      'youtube.com:80',
      'notyoutube.com:443',
      'www.youtube.com:443',
    ]) {
      const client = connect(Number(new URL(url).port), '127.0.0.1')
      const closed = once(client, 'close', { signal: AbortSignal.timeout(2500) })
      client.on('data', () => assert.fail('unexpected tunnel'))
      client.write('CONNECT ' + dest + ' HTTP/1.1\r\nHost: ' + dest + '\r\n\r\n')
      await closed
    }
  })
  assert.deepEqual(lookups, ['www.youtube.com'])
})

test('split progressive tracks merge locally, with one shared byte limit', async (t) => {
  const { acquire } = await import('../lib/network.js')
  const { probe } = await import('../lib/media.js')
  const dir = await mkdtemp(join(root, 'split-'))
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, 'demo.wav'),
    '-c:a',
    'aac',
    join(dir, 'track.m4a'),
  ])
  const video = await readFile(join(root, 'silent.mp4')),
    audio = await readFile(join(dir, 'track.m4a'))
  const source = { platform: 'youtube' }
  const data = {
    formats: [
      { url: 'https://test.googlevideo.com/a', protocol: 'https', acodec: 'aac', vcodec: 'none' },
      {
        url: 'https://test.googlevideo.com/v',
        protocol: 'https',
        acodec: 'none',
        vcodec: 'avc1',
        height: 360,
      },
    ],
  }
  wire(t, (u) => ({ body: [u.pathname === '/a' ? audio : video] }))
  const signal = AbortSignal.timeout(5000)
  const bytes = video.length + audio.length
  await acquire(source, { data }, dir, false, bytes, signal)
  const { meta } = await probe(dir, 'clip', signal)
  assert.equal(meta.has_audio, true)
  assert.equal(meta.width, 160)
  await assert.rejects(
    acquire(source, { data }, await mkdtemp(join(root, 'limited-')), false, bytes - 1, signal),
    /超出/,
  )
})

const netease = {
  allowNetwork: true,
  proactiveNetwork: false,
  mediaHosts: 'music.163.com,y.music.163.com,163cn.tv',
}
const shared = (raw) => contextOf({ readEvents: async () => [userText(raw)] }, 1)
const userText = (text) => ({
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
async function fakeYtDlp(t, script) {
  const binary = join(root, 'yt-dlp')
  await writeFile(binary, '#!/usr/bin/env node\n' + script)
  await chmod(binary, 0o700)
  const old = process.env.PATH
  process.env.PATH = root + ':' + old
  t.after(() => {
    process.env.PATH = old
  })
}

test('NetEase song links normalize fragment routes and drop sharer parameters', async () => {
  for (const host of ['music.163.com', 'y.music.163.com', '163cn.tv'])
    assert.ok(Config({}).mediaHosts.get().split(',').includes(host))
  for (const raw of [
    'https://music.163.com/#/song?id=123&userid=9',
    'https://y.music.163.com/m/song?userid=9&id=123&uct2=secret',
    'http://music.163.com/song?id=123',
  ]) {
    const context = await shared('分享单曲 ' + raw + ' (@网易云音乐)')
    const source = networkSource(raw, netease, context)
    assert.equal(source.platform, 'netease')
    assert.equal(source.url, 'https://music.163.com/song?id=123')
  }
  const context = await shared('https://music.163.com/#/song?id=123')
  assert.throws(
    () => networkSource('https://music.163.com/#/song?id=456', netease, context),
    /本轮/,
  )
  assert.throws(() => networkSource('https://music.163.com/', netease, context), /本轮/)
})

test('NetEase tracks are limited to the netease domain group', () => {
  const track = (host) => ({
    url: 'http://' + host + '/a.mp3',
    protocol: 'http',
    acodec: 'mp3',
    vcodec: 'none',
  })
  const count = (host) => tracks({ formats: [track(host)] }, 'netease', true).length
  for (const host of ['m701.music.126.net', 'm804.music.126.net']) assert.equal(count(host), 1)
  for (const host of ['music.126.net.example.org', 'evilmusic.126.net', 'vod.126.net'])
    assert.equal(count(host), 0)
})

test('163cn.tv expands to a song page and rejects dead or non-song links', async (t) => {
  const locations = {
    '/ok': 'https://y.music.163.com/m/song?id=123&uct2=secret',
    '/plain': 'http://music.163.com/song?id=123',
    '/dead': 'https://music.163.com/#404',
    '/list': 'https://y.music.163.com/m/playlist?id=5',
    '/away': 'https://other.test/song?id=1',
  }
  const requested = []
  wire(t, (u) => {
    requested.push(u.href)
    return { status: 302, headers: { location: locations[u.pathname] } }
  })
  await fakeYtDlp(
    t,
    'if(process.argv.at(-1)!=="https://music.163.com/song?id=123")process.exit(1)\n' +
      'console.log(JSON.stringify({duration:200,formats:[{protocol:"http",url:"http://m7.music.126.net/a.mp3",acodec:"mp3",vcodec:"none",abr:128,filesize:3200000}]}))',
  )
  const open = async (path) => {
    const url = 'http://163cn.tv' + path
    return inspect(
      networkSource(url, netease, await shared(url)),
      root,
      AbortSignal.timeout(5000),
    )
  }
  const result = await open('/ok')
  assert.equal(result.meta.duration_seconds, 200)
  assert.equal(result.meta.preview_only, undefined)
  assert.deepEqual(requested, ['https://163cn.tv/ok'])
  assert.equal((await open('/plain')).meta.duration_seconds, 200)
  await assert.rejects(open('/dead'), { code: 'UNSUPPORTED' })
  await assert.rejects(open('/list'), { code: 'UNSUPPORTED' })
  await assert.rejects(open('/away'), { code: 'POLICY', stage: 'redirect' })
})

test('NetEase trial clips are reported as previews by probe and listen', async (t) => {
  const bytes = await readFile(join(root, 'demo.wav'))
  wire(t, () => ({ body: [bytes] }))
  await fakeYtDlp(
    t,
    'console.log(JSON.stringify({duration:256,formats:[{protocol:"http",url:"http://m8.music.126.net/a.mp3",acodec:"mp3",vcodec:"none",abr:128,filesize:48000}]}))',
  )
  const url = 'https://music.163.com/#/song?id=123'
  cfg.allowNetwork = true
  turn([{ type: 'text', text: url }])
  const peek = await call('media_probe', { file: url })
  assert.equal(peek.preview_only, true)
  assert.equal(peek.duration_seconds, 3)
  assert.equal(peek.full_duration_seconds, 256)
  const heard = await call('music_listen', { file: peek.media_id })
  assert.equal(heard.preview_only, true)
  assert.equal(heard.full_duration_seconds, 256)
  assert.match(heard.notice, /试听/)
  assert.equal(heard.completed, true)
  const again = await call('media_probe', { file: peek.media_id })
  assert.equal(again.preview_only, true)
  assert.equal(again.duration_seconds, heard.duration_seconds)
})

test('NetEase unavailable and unknown songs are not reported as network failures', async (t) => {
  await fakeYtDlp(
    t,
    'console.error(process.argv.at(-1).endsWith("=1")?"ERROR: [netease:song] 1: No media links found; possibly due to geo restriction":"ERROR: list index out of range");process.exit(1)',
  )
  for (const [id, code] of [
    [1, 'UNAVAILABLE'],
    [2, 'NOT_FOUND'],
  ])
    await assert.rejects(
      inspect(
        { platform: 'netease', url: 'https://music.163.com/song?id=' + id },
        root,
        AbortSignal.timeout(5000),
      ),
      { code, stage: 'metadata' },
    )
})

test('metadata proxy upgrades only the NetEase song API from plaintext to HTTPS', async (t) => {
  const { withProxy } = await import('../lib/network.js')
  const { once } = await import('node:events')
  const { connect } = await import('node:net')
  const upstream = []
  wire(t, (u) => {
    upstream.push(u.href)
    return { body: ['{"code":200}'] }
  })
  const send = async (proxy, method, target) => {
    const client = connect(Number(new URL(proxy).port), '127.0.0.1')
    let reply = ''
    client.on('data', (chunk) => (reply += chunk))
    client.write(method + ' ' + target + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    await once(client, 'close', { signal: AbortSignal.timeout(2500) })
    return reply
  }
  const api = 'http://music.163.com/api/song/detail?id=1'
  await withProxy('netease', AbortSignal.timeout(5000), async (proxy) => {
    assert.match(await send(proxy, 'GET', api), /^HTTP\/1\.1 200[\s\S]*"code":200/)
    for (const [method, target] of [
      ['POST', api],
      ['GET', 'http://user:pw@music.163.com/api/x'],
      ['GET', 'http://music.163.com/song?id=1'],
      ['GET', 'http://music.163.com:8080/api/x'],
      ['GET', 'http://interface.music.163.com/api/x'],
      ['GET', 'http://example.org/api/x'],
    ])
      assert.match(await send(proxy, method, target), /^HTTP\/1\.1 403/)
  })
  await withProxy('youtube', AbortSignal.timeout(5000), async (proxy) => {
    assert.match(await send(proxy, 'GET', api), /^HTTP\/1\.1 403/)
  })
  assert.deepEqual(upstream, ['https://music.163.com/api/song/detail?id=1'])
})

test('truncated model output names the cause without echoing unsafe reasons', async () => {
  const { analyze } = await import('../lib/astra.js')
  const plan = { tool: 'music_listen', start: 0, seconds: 1, focus: '', frames: 0 }
  const run = async (details) => {
    const server = createServer((_req, res) =>
      res.end(JSON.stringify({ status: 'incomplete', incomplete_details: details, output: [] })),
    )
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { probe } = await import('../lib/media.js')
      const signal = AbortSignal.timeout(5000)
      await analyze({ ...(await probe(root, 'demo.wav', signal)), signal }, plan, {
        endpoint: 'http://127.0.0.1:' + server.address().port,
        key: 'k',
        model: 'm',
        maxOutput: 768,
        meter: { before: () => () => ({}) },
      })
    } finally {
      server.close()
    }
  }
  await assert.rejects(run({ reason: 'max_output_tokens' }), /maxOutput 上限（768 tokens/)
  await assert.rejects(run({ reason: 'content_filter' }), /content_filter/)
  await assert.rejects(run({ reason: 'Private Text!' }), (e) => !e.message.includes('Private'))
})

test('NetEase preview flags need a clear gap and a matching download', async (t) => {
  const long = join(root, 'twenty.wav')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=20', long])
  const bytes = await readFile(long)
  wire(t, () => ({ body: [bytes] }))
  const song = (duration, filesize) =>
    fakeYtDlp(
      t,
      'console.log(JSON.stringify({duration:' +
        duration +
        ',formats:[{protocol:"http",url:"http://m8.music.126.net/a.mp3",acodec:"mp3",vcodec:"none",abr:128,filesize:' +
        filesize +
        '}]}))',
    )
  cfg.allowNetwork = true
  const open = async (id) => {
    const url = 'https://music.163.com/song?id=' + id
    turn([{ type: 'text', text: url }])
    return call('media_probe', { file: url })
  }
  await song(30, 384000)
  assert.equal((await open(1)).preview_only, undefined)
  await song(256, 48000)
  const peek = await open(2)
  assert.equal(peek.preview_only, true)
  const heard = await call('music_listen', { file: peek.media_id })
  assert.equal(heard.duration_seconds, 20)
  assert.equal(heard.preview_only, undefined)
  const again = await call('media_probe', { file: peek.media_id })
  assert.equal(again.duration_seconds, 20)
  assert.equal(again.preview_only, undefined)
  assert.equal(again.full_duration_seconds, undefined)
  assert.equal(again.notice, undefined)
})

const qqmusic = { allowNetwork: true, proactiveNetwork: false, mediaHosts: 'y.qq.com' }
const qqPage = 'https://y.qq.com/n/ryqq/songDetail/002TbEFR0okf48'
const qqSong =
  'console.log(JSON.stringify({duration:3,title:"Fixture",formats:[' +
  '{protocol:"https",url:"https://dl.stream.qqmusic.qq.com/C200x.m4a?vkey=secret",vcodec:"none",abr:48},' +
  '{protocol:"https",url:"https://dl.stream.qqmusic.qq.com/M500x.mp3?vkey=secret",acodec:"mp3",vcodec:"none",abr:128}]}))'

test('QQ Music song links normalize to the ryqq route and drop tracking parameters', async () => {
  assert.ok(Config({}).mediaHosts.get().split(',').includes('y.qq.com'))
  for (const raw of [
    'https://y.qq.com/n/ryqq_v2/songDetail/002TbEFR0okf48?ADTAG=x&songtype=0&redirecttag=secret',
    'https://y.qq.com/n/ryqq/songDetail/002TbEFR0okf48?ADTAG=x',
    'http://y.qq.com/n/yqq/song/002TbEFR0okf48.html#stat=secret',
  ]) {
    const context = await shared('分享单曲 ' + raw + ' @QQ音乐')
    const source = networkSource(raw, qqmusic, context)
    assert.equal(source.platform, 'qqmusic')
    assert.equal(source.url, qqPage)
  }
})

test('QQ Music numbered short hosts are admitted by the y.qq.com entry only', async () => {
  const open = async (host, mediaHosts = 'y.qq.com') => {
    const raw = 'http://' + host + '/base/fcgi-bin/u?__=AbC123'
    const context = await shared('分享 ' + raw + ' @QQ音乐')
    return networkSource(raw, { ...qqmusic, mediaHosts }, context)
  }
  for (const host of ['c.y.qq.com', 'c6.y.qq.com']) {
    const source = await open(host)
    assert.equal(source.platform, 'qqmusic')
    assert.equal(source.url, 'https://' + host + '/base/fcgi-bin/u?__=AbC123')
    assert.deepEqual(source.extraHosts, [])
  }
  for (const host of ['c66.y.qq.com', 'i.y.qq.com', 'c6.y.qq.com.example.org'])
    await assert.rejects(open(host), { code: 'POLICY' })
  await assert.rejects(open('c6.y.qq.com', 'music.163.com'), { code: 'POLICY' })
})

test('QQ Music tracks and metadata tunnels are limited to the qqmusic domain group', async (t) => {
  const track = (host) => ({
    url: 'https://' + host + '/a.mp3',
    protocol: 'https',
    acodec: 'mp3',
    vcodec: 'none',
  })
  const count = (host) => tracks({ formats: [track(host)] }, 'qqmusic', true).length
  assert.equal(count('dl.stream.qqmusic.qq.com'), 1)
  for (const host of ['evilqqmusic.qq.com', 'qqmusic.qq.com.example.org', 'stream.qq.com'])
    assert.equal(count(host), 0)

  const { withProxy } = await import('../lib/network.js')
  const { once } = await import('node:events')
  const { connect } = await import('node:net')
  const lookups = []
  t.mock.method(dns, 'resolve4', async (name) => {
    lookups.push(name)
    return ['127.0.0.1']
  })
  await withProxy('qqmusic', AbortSignal.timeout(5000), async (url) => {
    for (const dest of ['www.qq.com:443', 'evily.qq.com:443', 'y.qq.com:443', 'u.y.qq.com:443']) {
      const client = connect(Number(new URL(url).port), '127.0.0.1')
      const closed = once(client, 'close', { signal: AbortSignal.timeout(2500) })
      client.write('CONNECT ' + dest + ' HTTP/1.1\r\nHost: ' + dest + '\r\n\r\n')
      await closed
    }
  })
  assert.deepEqual(lookups, ['y.qq.com', 'u.y.qq.com'])
})

test('QQ Music short links expand to a song page and reject dead or non-song links', async (t) => {
  const locations = {
    '/app': 'https://i.y.qq.com/v8/playsong.html?ADTAG=cbshare&appshare=iphone&media_mid=004HteaE0NJIeI&songid=&songmid=002TbEFR0okf48&type=0',
    '/app-plain': 'http://i.y.qq.com/v8/playsong.html?songmid=002TbEFR0okf48',
    '/no-mid': 'https://i.y.qq.com/v8/playsong.html?songid=1',
    '/ok': 'https://y.qq.com/n/ryqq_v2/songDetail/002TbEFR0okf48?ADTAG=x&songtype=0',
    '/plain': 'http://y.qq.com/n/ryqq_v2/songDetail/002TbEFR0okf48',
    '/list': 'https://y.qq.com/n/ryqq_v2/playlist/123',
    '/other': 'https://i.y.qq.com/n2/m/share/details/taoge.html?id=1',
    '/away': 'https://other.test/n/ryqq/songDetail/002TbEFR0okf48',
  }
  const requested = []
  wire(t, (u) => {
    requested.push(u.href)
    const location = locations[u.pathname]
    if (location) return { status: 302, headers: { location } }
    return { status: u.pathname === '/gone' ? 404 : 200 }
  })
  await fakeYtDlp(t, 'if(process.argv.at(-1)!=="' + qqPage + '")process.exit(1)\n' + qqSong)
  const open = async (url) =>
    inspect(networkSource(url, qqmusic, await shared(url)), root, AbortSignal.timeout(5000))
  const short = (path) => open('https://c6.y.qq.com' + path)
  const result = await short('/ok')
  assert.equal(result.meta.duration_seconds, 3)
  assert.equal(result.meta.has_audio, true)
  assert.equal(result.meta.has_video, false)
  assert.equal(result.meta.preview_only, undefined)
  assert.deepEqual(requested, ['https://c6.y.qq.com/ok'])
  assert.equal((await short('/plain')).meta.duration_seconds, 3)
  requested.length = 0
  assert.equal((await short('/app')).meta.duration_seconds, 3)
  assert.deepEqual(requested, ['https://c6.y.qq.com/app'])
  assert.equal((await short('/app-plain')).meta.duration_seconds, 3)
  await assert.rejects(short('/no-mid'), { code: 'UNSUPPORTED' })
  await assert.rejects(short('/list'), { code: 'UNSUPPORTED' })
  await assert.rejects(short('/other'), { code: 'UNSUPPORTED' })
  await assert.rejects(short('/away'), { code: 'POLICY', stage: 'redirect' })
  await assert.rejects(short('/gone'), { code: 'HTTP', stage: 'redirect' })
  requested.length = 0
  await assert.rejects(open('https://y.qq.com/n/ryqq/playlist/123'), { code: 'UNSUPPORTED' })
  assert.deepEqual(requested, [])
})

test('QQ Music share short link probes, listens and resumes with one download', async (t) => {
  const url = 'https://c6.y.qq.com/base/fcgi-bin/u?__=AbC123'
  const bytes = await readFile(join(root, 'demo.wav'))
  const requested = []
  wire(t, (u) => {
    requested.push(u.hostname + u.pathname)
    if (u.hostname === 'c6.y.qq.com')
      return {
        status: 302,
        headers: {
          location:
            'https://i.y.qq.com/v8/playsong.html?ADTAG=cbshare&appshare=iphone&media_mid=004HteaE0NJIeI&songid=&songmid=002TbEFR0okf48&type=0',
        },
      }
    return { body: [bytes] }
  })
  await fakeYtDlp(t, qqSong)
  cfg.allowNetwork = true
  turn([{ type: 'text', text: '分享单曲 ' + url + ' @QQ音乐' }])
  const peek = await call('media_probe', { file: url })
  assert.equal(peek.title, 'Fixture')
  const first = await call('music_listen', { file: peek.media_id, seconds: 1 })
  assert.equal(first.next_start, 1)
  const rest = await call('music_listen', { file: peek.media_id, resume: true })
  assert.equal(rest.completed, true)
  assert.deepEqual(requested, ['c6.y.qq.com/base/fcgi-bin/u', 'dl.stream.qqmusic.qq.com/M500x.mp3'])
})

test('QQ Music songs without an anonymous link are not reported as network failures', async (t) => {
  await fakeYtDlp(
    t,
    'console.error("ERROR: [qqmusic] 000EGaCJ3hvnTf: This video is only available for registered users. Use --cookies-from-browser or --cookies for the authentication.");process.exit(1)',
  )
  await assert.rejects(
    inspect(
      { platform: 'qqmusic', url: 'https://y.qq.com/n/ryqq/songDetail/000EGaCJ3hvnTf' },
      root,
      AbortSignal.timeout(5000),
    ),
    (error) => {
      assert.equal(error.code, 'LOGIN_REQUIRED')
      assert.equal(error.stage, 'metadata')
      assert.match(error.message, /绿钻 VIP/)
      assert.match(error.message, /不是网络故障/)
      assert.doesNotMatch(error.message, /cookies|yt-dlp 解析失败/)
      return true
    },
  )
})
