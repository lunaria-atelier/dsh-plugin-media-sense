// Test-only Cordis plugin loaded by agent-loop.mjs in a disposable DSH Web profile.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const { LlmAdapter, createUserMessage } = await import(process.env.TEST_LLM)
export const inject = ['agents', 'agentPresets', 'tools', 'llm', 'commands']
const tools = ['audio_listen', 'media_probe', 'music_listen', 'video_watch']
const path = '.dsh-im/inbound/20261219-010203-abcdef/01-tone.wav'
const cwd = process.env.DSH_HOME

// Drive the real tool executor and the next step. DSH can also make a
// separate title call without any tools; that must not advance the script.
class Offline extends LlmAdapter {
  async *stream({ tools: offered = [] }) {
    const name = offered.length ? this.script.shift() : undefined
    const call = offered.some((t) => t.name === name)
    const block = call
      ? {
          type: 'tool-call',
          id: randomUUID(),
          name,
          arguments: JSON.stringify({ file: this.file }),
        }
      : { type: 'text', text: 'OK' }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield call
      ? { type: 'tool-call-delta', index: 0, id: block.id, name, argumentsDelta: block.arguments }
      : { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
  }
}

export function apply(ctx) {
  const model = new Offline()
  ctx.llm.registerAdapter(['media-test'], model)
  run(ctx, model).then(
    () => console.log('MEDIA-HOST-OK'),
    (e) => {
      console.error(e.stack)
      console.log('MEDIA-HOST-FAIL')
    },
  )
}

async function run(ctx, model) {
  while (!existsSync(join(cwd, 'ready'))) await delay(50)
  await copyFile(join(cwd, 'tone.wav'), join(cwd, path))
  for (const id of ['normal', 'blocked']) await ctx.agentPresets.register({ id, plugins: [] })
  const legacy = typeof ctx.tools.resolve === 'function'
  const autonomous = process.env.TEST_PROBE === 'true' ? ['media_probe'] : []
  const received = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    received.push(body.includes('input_audio'))
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'tone' }] }],
        usage: { input_tokens: 3, output_tokens: 1, cost: 0 },
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.env.MEDIA_SENSE_MAGPIE_ENDPOINT =
    'http://127.0.0.1:' + server.address().port + '/v1/responses'
  try {
    for (const [label, source, header = 'normal', next] of [
      ['Web', { kind: 'user' }],
      ['Discord', { kind: 'user', rpcId: 'discord-test' }],
      ['QQ', { kind: 'user', rpcId: 'qq-test' }],
      ['timer', { kind: 'plugin:dsh-proactive', form: 'notice', summary: 'test' }],
      ['notice', { kind: 'user', form: 'notice', summary: 'test' }],
      ['deny', { kind: 'user' }, 'normal', 'blocked'],
      ['restore', { kind: 'user' }, 'blocked', 'normal'],
      ['blank', { kind: 'user' }, null, 'normal'],
      ['mounted', { kind: 'user' }, null],
    ]) {
      const { agent } = await ctx.agents.create({
        sessionId: 'test-' + randomUUID(),
        agentOptions: { provider: 'media-test', model: 'offline' },
        meta: { cwd, ...(header ? { agentPreset: header } : {}) },
        setup: async (scope) => {
          if (label === 'mounted') await ctx.agentPresets.mount(scope, 'normal')
        },
      })
      if (next) await ctx.agentPresets.select(agent, next)
      const blocked = next === 'blocked'
      const auto = source.form === 'notice'
      const expected = blocked ? [] : auto && legacy ? autonomous : tools
      const text = source.rpcId
        ? '<dsh_im_files>\n' + JSON.stringify({ files: [{ path }] }) + '\n</dsh_im_files>'
        : 'Listen'
      model.file = label === 'Discord' ? path : source.rpcId ? 'attachment:1' : 'tone.wav'
      model.script = label === 'Web' || auto ? ['media_probe', 'audio_listen'] : ['audio_listen']
      received.length = 0
      agent.send(
        createUserMessage({ source, content: [{ type: 'text', text }] }),
        'next-turn',
        true,
      )
      await agent.whenIdle()
      const session = agent.session
      const log = legacy ? session.snapshotEvents() : await session.readEvents(0)
      const headers = log.filter((e) => e.type === 'request/header')
      assert.equal(headers.length, 1, label + ' must have a stable request header')
      const names = (headers[0].data.header.tools ?? [])
        .map((t) => t.name)
        .filter((n) => tools.includes(n))
        .sort()
      assert.deepEqual(names, expected, label + ' first step')
      assert.deepEqual(received, blocked || auto ? [] : [true], label + ' audio uploads')
      assert.equal(log.at(-1).type, 'turn/end')
      const exec = { agent, signal: new AbortController().signal }
      const usage = await ctx.commands.find(agent, 'media').handler({ ...exec, rawInput: 'usage' })
      assert.equal(usage.kind, blocked ? 'error' : 'success', label + ' /media usage')
      if (blocked) {
        assert.match(usage.text, /禁用媒体命令/)
        // A stale reference must fail even if invoked outside the scoped tool set.
        await assert.rejects(
          ctx.tools.get('audio_listen').execute({ file: 'tone.wav' }, exec),
          /预设/,
        )
      }
      console.log('PASS ' + label + ' tools=' + names.length + ' uploads=' + received.length)
    }
  } finally {
    server.close()
  }
}
