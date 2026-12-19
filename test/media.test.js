import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { apply, Config } from '../index.js'

let root, server, methods, dispose, cfg, exec, sent, reply, receipt, attachments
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
  execFileSync('ffmpeg', ['-v', 'error', '-i', join(root, '素材.mp4'), '-vn', join(root, 'demo.wav')])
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
  apply(
    {
      get: (name) => (name === 'attachments' ? attachments : null),
      effect: (f) => {
        dispose = f()
      },
      tools: { register: (t) => methods.set(t.name, t) },
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) },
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
  exec.agent.session = {}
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

import { route } from '../lib/route.js'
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
test('provider keys stay separate, model override is per modality and HTTP LAN is opt-in', () => {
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
  assert.equal(route(c, 'video_watch', env).key, 'or')
  assert.throws(() => route(c, 'audio_listen', { MEDIA_SENSE_API_KEY: 'legacy' }), /OPENROUTER_KEY/)
  c.provider = 'magpie'
  c.defaultModel = 'group/media'
  assert.throws(() => route(c, 'video_watch', env), /HTTP/)
  env.MEDIA_SENSE_ALLOW_LAN_HTTP = '1'
  assert.equal(route(c, 'video_watch', env).key, 'mg')
  assert.equal(route(c, 'video_watch', env).model, 'group/media')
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
  const mock = { coverage: { frames: [] }, plan: { focus: '', seconds: 1 }, round: 0, hasAudio: true }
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
  cfg.autoUSD = 0.05
  const r = await call('video_watch')
  assert.equal(r.coverage.frames.length, 2)
  assert.equal(r.usage.requests, 1)
})
