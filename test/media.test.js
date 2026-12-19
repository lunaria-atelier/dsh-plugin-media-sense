import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { apply, Config } from '../index.js'

let root, server, methods, dispose, cfg, exec, sent, reply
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
    res.end(
      JSON.stringify({ status: 'completed', output, usage: { input_tokens: 12, output_tokens: 5 } }),
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.MEDIA_SENSE_ENDPOINT = 'http://127.0.0.1:' + server.address().port + '/v1/responses'
  process.env.MEDIA_SENSE_API_KEY = 'not-a-real-key'
})
after(async () => {
  server?.close()
  await rm(root, { recursive: true, force: true })
})
beforeEach(() => {
  sent = []
  reply = () => [message]
  cfg = Config({ mediaRoot: root, allowRemote: true, allowAdaptive: true, maxFrames: 3 })
  exec = { agent: { session: {} }, signal: new AbortController().signal }
  methods = new Map()
  apply(
    {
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
  assert.equal(Config({}).allowRemote, false)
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
