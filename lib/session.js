import { rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withSource, temporary } from './source.js'
import { reapStaleTempDirs } from './cleanup.js'
import { acquire, inspect, networkSource, MediaNetworkError } from './network.js'
import { probe } from './media.js'

// ffprobe reports decimal seconds, while audio is decoded at 24 kHz.
const sample = 1 / 24000
const MiB = 1024 ** 2
const expired = () => Error('media_id 已过期或不属于当前会话和预设，请重新分享。')
const owned = new Set()
function onExit() {
  for (const dir of owned) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}
const cleanup = (dir) =>
  rm(dir, { recursive: true, force: true })
    .then(() => {
      owned.delete(dir)
      if (!owned.size) process.off('exit', onExit)
    })
    .catch(() => {})
const identity = (m) => JSON.stringify(m.stamp)

// Platform metadata is an estimate until a file has been downloaded. Measured
// durations win, and trial flags survive only if the file agrees with them.
function reconcile(info, file) {
  if (!file) return info
  const { preview_only, full_duration_seconds, notice, ...meta } = info
  const { duration_seconds, audio_duration_seconds } = file
  return {
    ...meta,
    duration_seconds,
    ...(audio_duration_seconds && { audio_duration_seconds }),
    ...(preview_only &&
      Math.abs(duration_seconds - info.duration_seconds) < 5 && {
        preview_only,
        full_duration_seconds,
        notice,
      }),
  }
}

// Item identity is local to the live DSH Session and preset. Only imported
// bytes get private copies. Revalidate local files instead of pinning a path.
export function mediaStore(ctx) {
  // Cache and download directories are private to this plugin. A normal
  // finally/TTL handles the live process, while this one-shot sweep recovers
  // directories left behind by a crash or forced termination.
  const startupCleanup = reapStaleTempDirs()
  const items = new Map()
  const sessions = new WeakMap()
  let bytes = 0,
    transfers = 0
  async function transfer(job) {
    if (transfers >= 2) throw new MediaNetworkError('媒体下载繁忙，请稍后重试。')
    transfers++
    try {
      return await job()
    } finally {
      transfers--
    }
  }
  function drop(item) {
    if (!items.delete(item.id)) return
    clearTimeout(item.timer)
    item.state.keys.delete(item.key)
    item.closed = true
    item.controller.abort()
    for (const slot of item.slots.values()) {
      bytes -= slot.size
      void cleanup(slot.dir)
    }
  }
  function clear(session) {
    for (const item of items.values())
      if (!session || item.state === sessions.get(session)) drop(item)
  }
  ctx.on?.('session/disposed', (s) => clear(s), { global: true })
  function space(cfg, amount) {
    while (bytes + amount > cfg.maxCacheMiB * MiB || (items.size >= 128 && amount === 0)) {
      const oldest = Array.from(items.values()).find((x) => !x.busy)
      if (!oldest) throw new MediaNetworkError('媒体缓存空间不足。')
      drop(oldest)
    }
  }
  function entry(state, key, cfg, fields) {
    const current = state.keys.get(key)
    if (current && current.expires > Date.now()) return current
    if (current) drop(current)
    space(cfg, 0)
    const ttl = cfg.maxCacheMinutes * 60000
    const item = {
      state,
      key,
      id: 'ms_' + randomUUID(),
      ...fields,
      slots: new Map(),
      loading: new Map(),
      controller: new AbortController(),
      expires: Date.now() + ttl,
      busy: 0,
      spent: 0,
      audio: [],
      windows: [],
      frames: [],
      summaries: new Map(),
      cache: new Map(),
    }
    item.timer = setTimeout(() => drop(item), ttl)
    item.timer.unref()
    state.keys.set(key, item)
    items.set(item.id, item)
    return item
  }
  async function save(item, cfg, slot, m, signal) {
    const dir = await mkdtemp(join(tmpdir(), 'media-sense-cache-'))
    if (!owned.size) process.once('exit', onExit)
    owned.add(dir)
    try {
      const size = (await stat(m.src)).size
      if (size > cfg.maxCacheMiB * MiB) throw new MediaNetworkError('媒体缓存空间不足。')
      space(cfg, size)
      await copyFile(m.src, join(dir, 'clip'))
      const stored = await probe(dir, 'clip', signal)
      signal.throwIfAborted()
      if (item.closed || stored.stamp[2] !== size) throw expired()
      space(cfg, size)
      bytes += size
      item.slots.set(slot, { dir, size, m: stored })
      return stored
    } catch (e) {
      await cleanup(dir)
      throw e
    }
  }
  async function load(item, cfg, slot, m, signal) {
    const hit = item.slots.get(slot)
    if (hit) return hit.m
    if (!item.loading.has(slot)) {
      const job = m
        ? save(item, cfg, slot, m, signal)
        : transfer(() =>
            temporary(async (dir) => {
              const limit = cfg.maxDownloadMiB * MiB
              await acquire(item.source, item.info, dir, slot === 'audio', limit, signal)
              const result = await probe(dir, 'clip', signal)
              if (result.stamp[2] > limit) throw new MediaNetworkError('下载超出限制。')
              return save(item, cfg, slot, result, signal)
            }),
          )
      item.loading.set(
        slot,
        job.finally(() => item.loading.delete(slot)),
      )
    }
    return item.loading.get(slot)
  }
  async function use(session, scope, cfg, context, args, tool, signal, action) {
    await startupCleanup
    const { file } = args
    if (!session) {
      if (tool === 'media_probe' && !/^https?:/i.test(file))
        return withSource(ctx, cfg, session, context, file, signal, (m) => action(m))
      throw Error('请在会话轮次中调用。')
    }
    if (scope === false) throw Error('当前预设不可用。')
    let state = sessions.get(session)
    if (!state) {
      state = { keys: new Map(), flights: new Map() }
      sessions.set(session, state)
    }
    const key = (id) => JSON.stringify([scope, id])
    async function visit(item, original) {
      if (
        !item ||
        item.state !== state ||
        item.scope !== scope ||
        item.closed ||
        item.expires <= Date.now()
      )
        throw expired()
      if (item.attachment && !cfg.allowAttachments) throw Error('请先启用本轮附件。')
      const active = AbortSignal.any([signal, item.controller.signal])
      active.throwIfAborted()
      item.busy++
      try {
        let m = original
        if (item.source) {
          if (context.origin === 'auto' ? !cfg.proactiveNetwork : !cfg.allowNetwork)
            throw Error('此轮网络媒体获取未开启。')
          try {
            if (item.source.platform && !item.info) {
              item.lookup ??= transfer(() =>
                temporary((dir) => inspect(item.source, dir, active)),
              ).finally(() => {
                item.lookup = null
              })
              item.info = await item.lookup
            }
            if (tool === 'media_probe' && item.info) {
              const clip = item.slots.get('clip')?.m.meta
              const file = clip ?? item.slots.get('audio')?.m.meta
              m = { meta: { ...reconcile(item.info.meta, file), ...clip } }
            }
            else {
              const audio = tool === 'music_listen' || tool === 'audio_listen'
              const slot =
                audio && item.source.platform && !item.slots.has('clip') ? 'audio' : 'clip'
              m = await load(item, cfg, slot, null, active)
              if (item.info?.meta.preview_only) {
                const { preview_only, full_duration_seconds, notice } = reconcile(
                  item.info.meta,
                  m.meta,
                )
                if (preview_only)
                  m = { ...m, meta: { ...m.meta, preview_only, full_duration_seconds, notice } }
              }
            }
          } catch (e) {
            active.throwIfAborted()
            if (e instanceof MediaNetworkError) throw e
            throw Error('获取媒体失败，请检查公开链接、网络、格式与下载上限。')
          }
        } else if (item.attachment) m = await load(item, cfg, 'clip', original, active)
        else if (!m) {
          m = await probe(cfg.mediaRoot, item.file, active)
          if (identity(m) !== item.stamp) throw Error('本地素材已变化，请重新探测。')
        }
        active.throwIfAborted()
        return await action({ ...m, signal: active }, item, state)
      } finally {
        item.busy--
      }
    }
    if (/^ms_[\da-f-]{36}$/.test(file)) return visit(items.get(file))
    if (/^https?:/i.test(file)) {
      const source = networkSource(file, cfg, context)
      return visit(entry(state, key(source.url), cfg, { source, scope }))
    }
    return withSource(ctx, cfg, session, context, file, signal, (m, attachment = false) => {
      signal.throwIfAborted()
      const stamp = identity(m)
      return visit(
        entry(state, key([stamp, attachment]), cfg, { file, attachment, stamp, scope }),
        m,
      )
    })
  }
  return { use, clear }
}

export function merge(ranges) {
  const out = []
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const prev = out.at(-1)
    if (prev && a <= prev[1] + sample) prev[1] = Math.max(b, prev[1])
    else out.push([a, b])
  }
  return out
}

export function progress(item, duration, video) {
  const ranges = video ? item.windows : item.audio
  let cursor = 0,
    remaining = 0
  const gaps = []
  for (const [a, b] of [...ranges, [duration, duration]]) {
    const end = Math.min(a, duration)
    if (end > cursor + sample) {
      gaps.push([cursor, end])
      remaining += end - cursor
    }
    cursor = Math.max(cursor, b)
  }
  // FFmpeg may report a VBR container duration a few milliseconds longer
  // than the PCM it can actually decode. A final gap below the minimum clip
  // length cannot be requested as a standalone segment and retrying it only
  // repeats the same short decode. Keep the observed ranges intact, but treat
  // that undecodable tail as complete so resume/complete can terminate.
  const tail = gaps.at(-1)
  if (!video && duration >= 0.1 && tail && tail[1] === duration && tail[1] - tail[0] < 0.1)
    gaps.pop()
  remaining = gaps.reduce((sum, [a, b]) => sum + b - a, 0)
  const next = gaps[0]
  // FFmpeg tools require >=100 ms. Pad only a sub-minimum final gap.
  if (next && next[1] - next[0] < 0.1 && duration >= 0.1) {
    next[1] = Math.min(duration, next[0] + 0.1)
    next[0] = Math.max(0, next[1] - 0.1)
  }
  return {
    media_id: item.id,
    duration_seconds: duration,
    covered_audio: item.audio,
    sampled_windows: item.windows,
    frame_count: item.frames.length,
    remaining_seconds: remaining,
    next_start: next?.[0] ?? null,
    next_end: next?.[1] ?? null,
    can_continue: !!next,
    ...(video
      ? { sampling_complete: !gaps.length, completed: false }
      : { completed: !gaps.length }),
    media_usd: Number(item.spent.toFixed(8)),
    expires_at: new Date(item.expires).toISOString(),
  }
}
