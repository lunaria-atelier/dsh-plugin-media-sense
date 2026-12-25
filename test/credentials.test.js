import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { describeKey, keyRefOf, resolveKey, route } from '../lib/route.js'
import { analyze } from '../lib/astra.js'
import { daily, meter } from '../lib/budget.js'
import { command } from '../lib/command.js'
import { Config } from '../index.js'

const allRefs = [
  'MEDIA_SENSE_OPENROUTER_KEY',
  'MEDIA_SENSE_MAGPIE_KEY',
  'MEDIA_SENSE_OPENAI_KEY',
  'MEDIA_SENSE_API_KEY',
]

function mockCredentials(initial = {}, layers = {}) {
  const store = new Map(Object.entries(initial))
  const envLayers = new Map(Object.entries(layers))
  return {
    store,
    envLayers,
    async resolve(ref) {
      if (store.has(ref)) return { value: store.get(ref), source: 'file' }
      if (envLayers.has(ref)) return envLayers.get(ref)
      return undefined
    },
    async describe(ref) {
      if (store.has(ref))
        return { configured: true, source: 'file', writable: true, masked: 'sk-••••1234', extra: 'secret' }
      if (envLayers.has(ref))
        return { configured: true, source: envLayers.get(ref).source, writable: true }
      return { configured: false, writable: true }
    },
  }
}

test('keyRefOf and route map all four providers without reading secrets', () => {
  assert.equal(keyRefOf('openrouter'), 'MEDIA_SENSE_OPENROUTER_KEY')
  assert.equal(keyRefOf('magpie'), 'MEDIA_SENSE_MAGPIE_KEY')
  assert.equal(keyRefOf('openai'), 'MEDIA_SENSE_OPENAI_KEY')
  assert.equal(keyRefOf('legacy'), 'MEDIA_SENSE_API_KEY')
  assert.throws(() => keyRefOf('unknown'), /未知提供商/)

  const target = route(
    { provider: 'openrouter', musicModel: '', audioModel: '', videoModel: '', defaultModel: '' },
    'audio_listen',
    {},
  )
  assert.deepEqual(target, {
    endpoint: 'https://openrouter.ai/api/v1/responses',
    model: 'openai/gpt-6.3-astra',
    keyName: 'MEDIA_SENSE_OPENROUTER_KEY',
  })
  assert.equal('key' in target, false)
})

test('resolveKey and describeKey handle fallback, authority, rotation, validation and error containment', async () => {
  const ref = 'MEDIA_SENSE_OPENROUTER_KEY'
  const old = process.env[ref]
  process.env[ref] = 'ambient-should-not-bypass'
  try {
    // Without credential service: falls back to env and trims whitespace.
    assert.deepEqual(await resolveKey(undefined, ref, { [ref]: '  env-key-1 \n' }), {
      key: 'env-key-1',
      source: 'env',
    })
    assert.deepEqual(await describeKey(undefined, ref, { [ref]: 'env-key-1' }), {
      ref,
      configured: true,
      source: 'env',
      writable: false,
    })
    assert.deepEqual(await describeKey(undefined, ref, {}), {
      ref,
      configured: false,
      source: 'none',
      writable: false,
    })
    await assert.rejects(resolveKey(undefined, ref, {}), /MEDIA_SENSE_OPENROUTER_KEY/)

    // Reject illegal header chars without echoing secret value.
    for (const bad of ['Bearer sk-secret-value', 'sk-a\nsk-b', 'sk-中文-secret']) {
      await assert.rejects(
        resolveKey(undefined, ref, { [ref]: bad }),
        (err) => /MEDIA_SENSE_OPENROUTER_KEY/.test(err.message) && !err.message.includes(bad),
      )
    }

    // With credential service: absence is authoritative (never bypasses to process.env).
    const emptyCreds = mockCredentials()
    await assert.rejects(resolveKey(emptyCreds, ref), /未配置 MEDIA_SENSE_OPENROUTER_KEY/)
    assert.deepEqual(await describeKey(emptyCreds, ref), {
      ref,
      configured: false,
      source: 'none',
      writable: true,
    })

    // Precedence: file > env > project-env > user-env, live rotation and unset fallback.
    const creds = mockCredentials(
      { [ref]: 'managed-alpha' },
      { [ref]: { value: 'launch-env-key', source: 'env' } },
    )
    assert.deepEqual(await resolveKey(creds, ref), { key: 'managed-alpha', source: 'file' })
    const desc = await describeKey(creds, ref)
    assert.deepEqual(desc, { ref, configured: true, source: 'file', writable: true })
    assert.equal('masked' in desc, false)
    assert.equal('extra' in desc, false)

    creds.store.set(ref, 'managed-bravo')
    assert.deepEqual(await resolveKey(creds, ref), { key: 'managed-bravo', source: 'file' })

    creds.store.delete(ref)
    assert.deepEqual(await resolveKey(creds, ref), { key: 'launch-env-key', source: 'env' })
    creds.envLayers.set(ref, { value: 'proj-key', source: 'project-env' })
    assert.deepEqual(await resolveKey(creds, ref), { key: 'proj-key', source: 'project-env' })
    creds.envLayers.set(ref, { value: 'user-key', source: 'user-env' })
    assert.deepEqual(await resolveKey(creds, ref), { key: 'user-key', source: 'user-env' })

    // Blank stored value and illegal stored value fail loudly without leaking secret.
    creds.store.set(ref, '   ')
    await assert.rejects(resolveKey(creds, ref), /空白（来源：file）/)
    creds.store.set(ref, 'Bearer leaked-secret-123')
    await assert.rejects(
      resolveKey(creds, ref),
      (err) => /来源：file/.test(err.message) && !err.message.includes('leaked-secret-123'),
    )

    // Store errors are contained and never expose raw error text.
    const broken = {
      async resolve() {
        throw Error('yaml line: sk-ultra-secret-value')
      },
      async describe() {
        throw Error('yaml line: sk-ultra-secret-value')
      },
    }
    await assert.rejects(
      resolveKey(broken, ref),
      (err) => /MEDIA_SENSE_OPENROUTER_KEY/.test(err.message) && !err.message.includes('sk-ultra-secret'),
    )
    await assert.rejects(
      describeKey(broken, ref),
      (err) => /MEDIA_SENSE_OPENROUTER_KEY/.test(err.message) && !err.message.includes('sk-ultra-secret'),
    )
  } finally {
    if (old === undefined) delete process.env[ref]
    else process.env[ref] = old
  }
})

test('HTTP rotation uses fresh keys, 401/403 reports source without fallback or leaks, ledger records pending', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ms-cred-'))
  const oldState = process.env.MEDIA_SENSE_STATE_DIR
  process.env.MEDIA_SENSE_STATE_DIR = stateDir
  const auths = []
  let status = 200
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    auths.push(req.headers.authorization)
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end('secret-upstream-detail')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '观察完成' }] }],
        usage: { input_tokens: 10, output_tokens: 5, cost: 0.001 },
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/responses'
    const ref = 'MEDIA_SENSE_MAGPIE_KEY'
    const creds = mockCredentials(
      { [ref]: 'key-alpha' },
      { [ref]: { value: 'key-env-fallback', source: 'env' } },
    )
    const cfg = {
      provider: 'magpie',
      inputRate: 8,
      outputRate: 40,
      sharedUSD: 1,
      autoUSD: 1,
      mediaUSD: 1,
      dailyUSD: 5,
      maxOutput: 256,
    }
    const media = {
      meta: { duration_seconds: 2, has_audio: false, width: 160, height: 90, source_fps: 10 },
      signal: new AbortController().signal,
    }
    const plan = { tool: 'video_watch', adaptive: true, start: 0, seconds: 2, frames: 2, focus: '' }

    // First call with key-alpha (adaptive avoids ffmpeg while exercising HTTP + meter + auth header).
    // Stub a message reply directly? analyze checks coverage.frames/audio unless non-empty; return
    // 401/403 tests and also test a round trip using video_metadata_call? Wait: response without
    // coverage triggers '未获得有效媒体观察', so verify header + reported charge on that call or
    // check both 200 rotation and 401/403 failure.
    await assert.rejects(
      analyze(media, plan, { endpoint, model: 'm1', ...(await resolveKey(creds, ref)), maxOutput: 256, meter: meter(cfg, 'shared', 'm1') }),
      /未获得有效媒体观察/,
    )
    creds.store.set(ref, 'key-bravo')
    await assert.rejects(
      analyze(media, plan, { endpoint, model: 'm1', ...(await resolveKey(creds, ref)), maxOutput: 256, meter: meter(cfg, 'shared', 'm1') }),
      /未获得有效媒体观察/,
    )
    assert.deepEqual(auths, ['Bearer key-alpha', 'Bearer key-bravo'])

    // 401 with managed key: reports source, no silent fallback, no secret or body leak, pending row recorded.
    const beforeRows = daily().rows.reduce((n, r) => n + r.requests, 0)
    auths.length = 0
    status = 401
    await assert.rejects(
      analyze(media, plan, {
        endpoint,
        model: 'm1',
        ...(await resolveKey(creds, ref)),
        maxOutput: 256,
        meter: meter(cfg, 'shared', 'm1'),
      }),
      (err) =>
        err.message.includes('Responses HTTP 401（凭据来源：file）') &&
        !err.message.includes('key-bravo') &&
        !err.message.includes('key-env-fallback') &&
        !err.message.includes('secret-upstream-detail'),
    )
    assert.deepEqual(auths, ['Bearer key-bravo'])
    const after401 = daily()
    assert.equal(after401.rows.reduce((n, r) => n + r.requests, 0), beforeRows + 1)
    assert.equal(after401.rows.some((r) => r.basis === 'pending'), true)

    // 403 after unset falls back to env and reports source=env.
    creds.store.delete(ref)
    auths.length = 0
    status = 403
    await assert.rejects(
      analyze(media, plan, {
        endpoint,
        model: 'm1',
        ...(await resolveKey(creds, ref)),
        maxOutput: 256,
        meter: meter(cfg, 'shared', 'm1'),
      }),
      (err) => err.message.includes('Responses HTTP 403（凭据来源：env）') && !err.message.includes('key-env-fallback'),
    )
    assert.deepEqual(auths, ['Bearer key-env-fallback'])
  } finally {
    server.close()
    if (oldState === undefined) delete process.env.MEDIA_SENSE_STATE_DIR
    else process.env.MEDIA_SENSE_STATE_DIR = oldState
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('/media credentials command and missing-key pre-check avoid leaks and ledger writes', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ms-cmd-'))
  const oldState = process.env.MEDIA_SENSE_STATE_DIR
  const oldEndpoint = process.env.MEDIA_SENSE_MAGPIE_ENDPOINT
  process.env.MEDIA_SENSE_STATE_DIR = stateDir
  process.env.MEDIA_SENSE_MAGPIE_ENDPOINT = 'http://127.0.0.1:1/v1/responses'
  try {
    const creds = mockCredentials({ MEDIA_SENSE_MAGPIE_KEY: 'super-secret-token' })
    const cfg = Config({
      provider: 'magpie',
      defaultModel: 'm',
      allowRemote: true,
      excludePresets: 'blocked',
    })
    const current = () =>
      Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, v?.get ? v.get() : v]))
    const registry = { presetForSession: (s) => s?.header?.agentPreset }
    const ctx = {
      get: (name) =>
        name === 'credentials' ? creds : name === 'agentPresets' ? registry : undefined,
    }
    const cmd = command(current, () => new AbortController().signal, ctx)
    const normal = { session: { header: { agentPreset: 'general' } } }
    const blocked = { session: { header: { agentPreset: 'blocked' } } }

    const res = await cmd.handler({ rawInput: 'credentials', signal: new AbortController().signal, agent: normal })
    assert.equal(res.kind, 'success')
    assert.equal(
      res.text,
      'magpie · MEDIA_SENSE_MAGPIE_KEY · configured=true · source=file · writable=true',
    )
    assert.doesNotMatch(res.text, /super-secret|••••|1234/)

    const denied = await cmd.handler({ rawInput: 'credentials', signal: new AbortController().signal, agent: blocked })
    assert.equal(denied.kind, 'error')
    assert.match(denied.text, /禁用媒体命令/)

    // Missing key on /media test audio fails before ledger write or ffmpeg.
    creds.store.delete('MEDIA_SENSE_MAGPIE_KEY')
    const testRes = await cmd.handler({
      rawInput: 'test audio',
      signal: new AbortController().signal,
      agent: normal,
    })
    assert.equal(testRes.kind, 'error')
    assert.match(testRes.text, /未配置 MEDIA_SENSE_MAGPIE_KEY/)
    assert.equal(daily().rows.length, 0)

    // Tool path in apply(): route + resolveKey executes before state.count++ and meter.before
    // (when FFmpeg probe succeeds; without FFmpeg, verify command + route pre-check cleanly).
    let meterCalls = 0
    const spyMeter = {
      before() {
        meterCalls++
        throw Error('should not be called')
      },
    }
    const target = route(current(), 'audio_listen')
    await assert.rejects(async () => {
      const auth = await resolveKey(creds, target.keyName)
      return analyze(
        { meta: { duration_seconds: 1, has_audio: false, width: 160, height: 90, source_fps: 10 }, signal: new AbortController().signal },
        { tool: 'video_watch', adaptive: true, start: 0, seconds: 1, frames: 2, focus: '' },
        { ...target, ...auth, maxOutput: 256, meter: spyMeter },
      )
    }, /未配置 MEDIA_SENSE_MAGPIE_KEY/)
    assert.equal(meterCalls, 0)
    assert.equal(daily().rows.length, 0)
  } finally {
    if (oldState === undefined) delete process.env.MEDIA_SENSE_STATE_DIR
    else process.env.MEDIA_SENSE_STATE_DIR = oldState
    if (oldEndpoint === undefined) delete process.env.MEDIA_SENSE_MAGPIE_ENDPOINT
    else process.env.MEDIA_SENSE_MAGPIE_ENDPOINT = oldEndpoint
    await rm(stateDir, { recursive: true, force: true })
  }
})

// Minimal React-like renderer to test client.js without a browser or DOM dependency.
function loadClient(code) {
  let plugin
  const states = []
  let cursor = 0
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() }
    },
    useState(initial) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], set]
    },
    useSyncExternalStore(_sub, getSnapshot) {
      return getSnapshot()
    },
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          plugin = entry.factory(() => react)
        },
      },
    },
  }
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  return {
    plugin,
    render(Component) {
      cursor = 0
      return Component()
    },
  }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findNodes(child, pred, out)
  return out
}

function textOf(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children || []).map(textOf).join('')
}

function makeClientCtx({ withRemote = true, describeResult } = {}) {
  const slots = new Map()
  const dict = new Map()
  const listeners = new Map()
  const remoteListeners = new Map()
  const mutations = []
  const remoteCalls = []
  let live = {
    status: 'ready',
    revision: 1,
    writable: true,
    value: { provider: 'openrouter', defaultModel: '', musicModel: '', audioModel: '', videoModel: '' },
  }
  const remote = {
    credentials: {
      async describe(refs) {
        remoteCalls.push(['describe', refs])
        return describeResult
          ? describeResult(refs)
          : {
              ok: true,
              value: {
                MEDIA_SENSE_OPENROUTER_KEY: { configured: true, source: 'env', writable: true },
                MEDIA_SENSE_MAGPIE_KEY: { configured: false, writable: true },
                MEDIA_SENSE_OPENAI_KEY: { configured: false, writable: true },
                MEDIA_SENSE_API_KEY: { configured: false, writable: true },
              },
            }
      },
      async set(ref, value) {
        remoteCalls.push(['set', ref, value])
        return { ok: true }
      },
      async unset(ref) {
        remoteCalls.push(['unset', ref])
        return { ok: true }
      },
    },
    $on(event, fn) {
      remoteListeners.set(event, fn)
      return () => remoteListeners.delete(event)
    },
  }
  const ctx = {
    effect(fn) {
      return fn()
    },
    locale: {
      register(ns, entry) {
        dict.set(ns, entry.zh)
        return () => dict.delete(ns)
      },
      bind(ns) {
        return (k) => dict.get(ns)?.[k] ?? k
      },
    },
    configForms: {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => live,
        mutate: async (ops) => {
          mutations.push(ops)
          return true
        },
      }),
      whileServed: (_ids, fn) => fn(),
    },
    slots: {
      inject: (_slot, fn) => fn(),
      register: (desc, comp) => {
        slots.set(desc.name, comp)
        return () => slots.delete(desc.name)
      },
    },
    inject(services, fn) {
      if (withRemote && services.includes('remote.credentials')) {
        fn({
          remote,
          effect: (cb) => cb(),
          on: (event, cb) => {
            listeners.set(event, cb)
            return () => listeners.delete(event)
          },
        })
      }
    },
  }
  return { ctx, slots, mutations, remoteCalls, remoteListeners, listeners, setLive: (v) => (live = v) }
}

const plain = (v) => JSON.parse(JSON.stringify(v))

test('client.js falls back cleanly without remote.credentials or on gateway/internal', async () => {
  const code = await readFile(resolve(import.meta.dirname, '../client.js'), 'utf8')

  const noRemote = loadClient(code)
  assert.deepEqual(plain(noRemote.plugin.inject), ['slots', 'locale', 'configForms'])
  const h1 = makeClientCtx({ withRemote: false })
  noRemote.plugin.apply(h1.ctx)
  const tree1 = noRemote.render(h1.slots.get('settings.section'))
  assert.match(textOf(tree1), /服务环境变量.*MEDIA_SENSE_OPENROUTER_KEY/)

  const absentProvider = loadClient(code)
  const h2 = makeClientCtx({
    withRemote: true,
    describeResult: () => ({ ok: false, error: { code: 'gateway/internal', message: 'absent' } }),
  })
  absentProvider.plugin.apply(h2.ctx)
  await new Promise((r) => setImmediate(r))
  const tree2 = absentProvider.render(h2.slots.get('settings.section'))
  assert.match(textOf(tree2), /服务环境变量.*MEDIA_SENSE_OPENROUTER_KEY/)
})

test('client.js manages write-only credentials, clears drafts on provider switch, validates and refreshes', async () => {
  const code = await readFile(resolve(import.meta.dirname, '../client.js'), 'utf8')
  const { plugin, render } = loadClient(code)
  let currentViews = {
    MEDIA_SENSE_OPENROUTER_KEY: { configured: true, source: 'env', writable: true },
    MEDIA_SENSE_MAGPIE_KEY: { configured: false, writable: true },
    MEDIA_SENSE_OPENAI_KEY: { configured: false, writable: true },
    MEDIA_SENSE_API_KEY: { configured: false, writable: true },
  }
  const h = makeClientCtx({
    describeResult: () => ({ ok: true, value: { ...currentViews } }),
  })
  plugin.apply(h.ctx)
  await new Promise((r) => setImmediate(r))

  const Page = h.slots.get('settings.section')
  assert.deepEqual(plain(h.remoteCalls[0]), ['describe', allRefs])

  let tree = render(Page)
  assert.match(textOf(tree), /DSH 凭据服务.*MEDIA_SENSE_OPENROUTER_KEY.*启动环境变量/)
  const pwInput = () => findNodes(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  const btn = (label) => findNodes(tree, (n) => n.type === 'button' && textOf(n) === label)[0]

  // Initially unset button is disabled because source is env, not file.
  assert.equal(btn('移除托管值').props.disabled, true)
  assert.equal(btn('保存密钥').props.disabled, true)

  // Reject Bearer prefix / spaces.
  pwInput().props.onChange({ target: { value: 'Bearer sk-bad' } })
  tree = render(Page)
  assert.equal(btn('保存密钥').props.disabled, true)
  assert.match(textOf(tree), /勿含空白/)

  // Valid key writes trimmed value via remote.credentials.set and never touches configForms.mutate.
  pwInput().props.onChange({ target: { value: '  sk-or-test-999  ' } })
  tree = render(Page)
  assert.equal(btn('保存密钥').props.disabled, false)
  currentViews = {
    ...currentViews,
    MEDIA_SENSE_OPENROUTER_KEY: {
      configured: true,
      source: 'file',
      writable: true,
      masked: 'sk-or-••••-999',
    },
  }
  await btn('保存密钥').props.onClick()
  assert.deepEqual(plain(h.remoteCalls.at(-2)), ['set', 'MEDIA_SENSE_OPENROUTER_KEY', 'sk-or-test-999'])
  assert.equal(h.mutations.length, 0)
  tree = render(Page)
  assert.equal(pwInput().props.value, '')
  assert.match(pwInput().props.placeholder, /sk-or-••••-999/)
  assert.match(textOf(tree), /本地凭据库/)
  assert.equal(btn('移除托管值').props.disabled, false)

  // Unset removes stored value and refreshes status.
  currentViews = {
    ...currentViews,
    MEDIA_SENSE_OPENROUTER_KEY: { configured: true, source: 'env', writable: true },
  }
  await btn('移除托管值').props.onClick()
  assert.deepEqual(plain(h.remoteCalls.at(-2)), ['unset', 'MEDIA_SENSE_OPENROUTER_KEY'])
  tree = render(Page)
  assert.match(textOf(tree), /已移除托管密钥/)
  assert.match(textOf(tree), /启动环境变量/)

  // Switching provider drops any unsaved key typed for previous provider and shows extra env hint for Magpie.
  pwInput().props.onChange({ target: { value: 'sk-openrouter-draft' } })
  tree = render(Page)
  const providerSelect = findNodes(tree, (n) => n.type === 'select')[0]
  providerSelect.props.onChange({ target: { value: 'magpie' } })
  tree = render(Page)
  assert.equal(pwInput().props.value, '')
  assert.match(textOf(tree), /MEDIA_SENSE_MAGPIE_KEY/)
  assert.match(textOf(tree), /MEDIA_SENSE_MAGPIE_ENDPOINT/)

  // Host events trigger live refresh.
  const countBefore = h.remoteCalls.filter((c) => c[0] === 'describe').length
  h.remoteListeners.get('credentials/reference-updated')('UNRELATED_KEY')
  assert.equal(h.remoteCalls.filter((c) => c[0] === 'describe').length, countBefore)
  h.remoteListeners.get('credentials/reference-updated')('MEDIA_SENSE_MAGPIE_KEY')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.remoteCalls.filter((c) => c[0] === 'describe').length, countBefore + 1)
  h.listeners.get('connection/reset')()
  await new Promise((r) => setImmediate(r))
  assert.equal(h.remoteCalls.filter((c) => c[0] === 'describe').length, countBefore + 2)
})
