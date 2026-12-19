import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config } from '../index.js'
import { contextOf } from '../lib/source.js'

const all = ['media_probe', 'music_listen', 'audio_listen', 'video_watch']
const user = { source: { kind: 'user' }, content: [] }
const notice = { source: { kind: 'user', form: 'notice' }, content: [] }

function fixture({ modern = false, ...options } = {}) {
  const events = [{ type: 'turn/start' }]
  const session = { header: { agentPreset: 'general' }, snapshotEvents: (n) => events.slice(n) }
  const hooks = {},
    tools = new Map(),
    boundary = { openTurnStartSeq: 0, lastTurn: 1 }
  let selected, mask, command
  const agent = {
    session,
    ctx: {
      tools: {
        restrict: ({ deny }) => {
          mask = deny
          return () => {
            mask = undefined
          }
        },
      },
    },
  }
  const registry = {
    presetForSession: (s) => {
      assert.equal(s, session)
      if (selected instanceof Error) throw selected
      return selected
    },
  }
  const ctx = {
    on: (key, fn, opts) => {
      if (key !== 'loader/volatile-update') assert.equal(opts?.global, true)
      hooks[key] = fn
    },
    effect: (fn) => fn(),
    get: (key) => (key === 'agentPresets' ? registry : undefined),
    inject: ([key], fn) => {
      if (key === 'commands')
        fn({
          commands: {
            register: (cmd) => {
              command = cmd
            },
          },
        })
    },
    agents: { turnBoundaryOf: () => boundary, list: () => [agent], get: () => agent },
    tools: {
      resolve: modern ? undefined : () => {},
      register: (def, options) => {
        tools.set(def.name, { def, ...options })
        return () => tools.delete(def.name)
      },
    },
  }
  apply(ctx, Config({ allowRemote: true, ...options }))
  const exec = { agent, signal: new AbortController().signal }
  return {
    session,
    events,
    hooks,
    boundary,
    registry,
    claim: (message = user, turn = 1) => hooks['agent/inbox/claimed']({ agent, message, turn }),
    select: (id) => {
      selected = id
      hooks['agent-preset/selected']?.('s', id)
    },
    visible: async (target = agent) => {
      const names = []
      for (const [name, { when }] of tools) {
        if (!mask?.includes(name) && (!when || (await when({ ...exec, agent: target }))))
          names.push(name)
      }
      return names
    },
    execute: () => tools.get('audio_listen').def.execute({ file: 'absent.wav' }, exec),
    command: () => command.handler({ ...exec, rawInput: 'bad-input' }),
  }
}

test('0.2 claimed input admits tools before append, never grants execution by itself', async () => {
  const f = fixture({ proactiveProbe: false })
  assert.deepEqual(await f.visible(), [])
  f.claim(user, 2)
  f.claim(notice)
  assert.deepEqual(await f.visible(), [])
  f.claim()
  f.claim(notice) // a batch may include both
  assert.deepEqual(await f.visible(), all)
  assert.deepEqual(await f.visible({ session: { ...f.session } }), [])
  await assert.rejects(f.execute(), /主动/)
  f.hooks['session/event'](f.session, { type: 'step/start' })
  assert.deepEqual(await f.visible(), [])
  f.events.push({ type: 'user/message', data: user })
  assert.deepEqual(await f.visible(), all)
})

test('0.2 discarded claims cannot leak across turn boundaries, rejection or disposal', async () => {
  const f = fixture()
  f.claim()
  f.boundary.openTurnStartSeq = 11
  assert.deepEqual(await f.visible(), ['media_probe'])
  f.claim()
  f.hooks['session/event'](f.session, { type: 'turn/end' })
  assert.deepEqual(await f.visible(), ['media_probe'])
  f.claim()
  f.hooks['session/disposed'](f.session)
  assert.deepEqual(await f.visible(), ['media_probe'])
})

for (const modern of [false, true]) {
  test(
    '0.' +
      (modern ? '3 masks' : '2 predicates') +
      ', execution and /media follow the selected preset',
    async () => {
      const f = fixture({ modern, excludePresets: 'other，blocked' })
      f.events.push({ type: 'user/message', data: user })
      assert.deepEqual(await f.visible(), all)
      for (const id of ['blocked', new Error('projection unavailable')]) {
        f.select(id)
        assert.deepEqual(await f.visible(), [])
        await assert.rejects(f.execute(), /预设/)
        assert.match((await f.command()).text, /禁用媒体命令/)
      }
      f.session.header.agentPreset = 'blocked'
      f.select('general')
      assert.deepEqual(await f.visible(), all)
      assert.match((await f.command()).text, /usage/)
      delete f.session.header.agentPreset
      f.select('normal')
      assert.deepEqual(await f.visible(), all)
      f.select(null)
      assert.deepEqual(await f.visible(), [])
      f.registry.composedPreset = () => 'normal'
      f.select(null)
      assert.deepEqual(await f.visible(), all)
      f.registry.composedPreset = () => 'blocked'
      f.select(null)
      assert.deepEqual(await f.visible(), [])
      f.session.header.origin = 'subagent'
      f.select('general')
      assert.deepEqual(await f.visible(), [])
    },
  )
}

const path = '.dsh-im/inbound/20261219-013000-X8j46u/01-file.ogg'
const manifest = {
  type: 'text',
  text: '<dsh_im_files>\n' + JSON.stringify({ files: [{ path }] }) + '\n</dsh_im_files>',
}
const read = (...messages) =>
  contextOf(
    {
      readEvents: async () => messages.map((data) => ({ type: 'user/message', data })),
    },
    0,
  )

test('notice cannot contribute user authority or shift attachment indices in a mixed turn', async () => {
  const ref = { attachmentId: 'notice-file' }
  const entry = {
    source: { ...notice.source, rpcId: 'qq-123' },
    content: [manifest, { type: 'file', attachment: ref }],
  }
  assert.deepEqual(await read(entry), { origin: 'auto', files: [] })
  assert.deepEqual(await read(entry, user), { origin: 'shared', files: [] })
  const f = fixture()
  f.events.push({ type: 'user/message', data: entry })
  await assert.rejects(f.execute(), /主动/)
})

test('only known dsh-im rpcId prefixes may contribute a staged file', async () => {
  const from = (rpcId) => read({ source: { kind: 'user', rpcId }, content: [manifest] })
  for (const channel of [
    'discord',
    'qq',
    'telegram',
    'weixin',
    'feishu',
    'slack',
    'matrix',
    'dingtalk',
    'wecom',
    'wecomapp',
    'whatsapp',
    'imessage',
    'email',
  ]) {
    assert.deepEqual((await from(channel + '-steer-fixture')).files, [{ path }], channel)
  }
  for (const id of ['web-123', 'im-123', 'qq', 'qq-', 'notqq-123', 'qqx-123', null, ['qq-123']])
    assert.deepEqual((await from(id)).files, [])
})
