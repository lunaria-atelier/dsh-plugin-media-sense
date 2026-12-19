import { mkdtemp, open, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { probe } from './media.js'

const maxBytes = 128 * 1024 ** 2
// Explicit rpcIdPrefix values in @xmanrui/dsh-im 5.14.1. A prefix is only
// a format hint. The attachment opt-in and local path checks still apply.
const imRpc =
  /^(?:discord|qq|telegram|weixin|feishu|slack|matrix|dingtalk|wecom|wecomapp|whatsapp|imessage|email)-./

export function isUserInput(message) {
  return message?.source?.kind === 'user' && message.source.form !== 'notice'
}

// Only inspect user-originated content in this open turn. Never parse a
// manifest from an assistant, tool output, retrieved memory or an older turn.
export async function contextOf(session, turn, signal) {
  const context = { origin: 'auto', files: [] }
  if (!session || !Number.isSafeInteger(turn) || turn < 0) return context
  signal?.throwIfAborted()
  let events
  if (typeof session.readEvents === 'function') events = await session.readEvents(turn)
  else if (typeof session.eventAt === 'function' && Number.isSafeInteger(session.seq)) {
    // The 0.2 session has indexed reads. Capture the upper bound before iteration.
    const end = session.seq
    events = []
    for (let i = turn; i < end; i++) {
      const event = session.eventAt(i)
      if (!event) return context
      events.push(event)
    }
  } else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents(turn)
  else return context
  signal?.throwIfAborted()
  for (const { type, data } of events) {
    if (type === 'turn/end') return { origin: 'auto', files: [] }
    if (type !== 'user/message' || !isUserInput(data)) continue
    context.origin = 'shared'
    for (const block of data.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        for (const [link] of block.text.matchAll(/https?:\/\/[^\s<>"，。！？、【】（）]+/gi)) {
          const u = URL.parse(link.replace(/[.,!;)]+$/, ''))
          if (u) {
            u.hash = ''
            ;(context.urls ??= new Set()).add(u.href)
          }
        }
      }
      if (block.type === 'file' && block.attachment?.attachmentId)
        context.files.push({ ref: block.attachment })
      if (
        block.type !== 'text' ||
        typeof data.source.rpcId !== 'string' ||
        !imRpc.test(data.source.rpcId)
      )
        continue
      if (typeof block.text !== 'string') continue
      const match = block.text.match(/<dsh_im_files>\s*(\{[^\n]*\})\s*<\/dsh_im_files>\s*$/)
      if (!match) continue
      let manifest
      try {
        manifest = JSON.parse(match[1])
      } catch {
        continue
      }
      if (!Array.isArray(manifest?.files)) continue
      for (const f of manifest.files) {
        const p = f?.path
        if (
          typeof p === 'string' &&
          /^\.dsh-im\/inbound\/\d{8}-\d{6}-[a-zA-Z0-9]{6}\/\d{2,}-[^/\\:\x00-\x1f]+$/.test(p)
        )
          context.files.push({ path: p })
      }
    }
  }
  return context
}

export async function temporary(action) {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sense-'))
  try {
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function withSource(ctx, cfg, session, context, file, signal, action) {
  if (typeof file !== 'string') throw Error('请提供文件或 media_id。')
  const im = path.posix.normalize(file.replaceAll('\\', '/')).startsWith('.dsh-im/')
  if (!im && !file.startsWith('attachment:')) {
    if (!cfg.mediaRoot && context.files.length)
      throw Error('访问本轮附件请使用 attachment:1 或清单原始 path。')
    return action(await probe(cfg.mediaRoot, file, signal))
  }
  if (!cfg.allowAttachments) throw Error('请先启用本轮附件。')
  if (!im && !/^attachment:[1-9]\d*$/.test(file)) throw Error('请用 attachment:1 表示第一个附件。')
  const selected = im
    ? context.files.find((f) => f.path === file)
    : context.files[Number(file.slice(11)) - 1]
  if (!selected) throw Error('本轮没有该附件。请重新发送文件和问题。')
  if (selected.path) {
    const cwd = ctx.get?.('workingDirectory')?.get?.(session) ?? session.header?.cwd
    if (!cwd || !path.isAbsolute(cwd)) throw Error('当前会话没有本地工作区。')
    const base = await realpath(cwd).catch(() => null)
    const src = base && path.join(base, selected.path)
    if (!src || (await realpath(src).catch(() => null)) !== src)
      throw Error('IM 附件已过期或路径异常。')
    const info = await stat(src).catch(() => null)
    if (!info?.isFile() || info.size > maxBytes) throw Error('IM 附件不可用或超过 128 MiB。')
    return action(await probe(path.dirname(src), path.basename(src), signal), true)
  }
  const { ref } = selected
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > maxBytes)
    throw Error('附件大小无效或超过 128 MiB。')
  const store = ctx.get?.('attachments')
  if (!store?.readFileStream) throw Error('当前宿主无法读取附件流。')
  return temporary(async (dir) => {
    const fd = await open(path.join(dir, 'clip'), 'wx', 0o600)
    try {
      let count = 0
      for await (const chunk of store.readFileStream(ref, signal)) {
        signal.throwIfAborted()
        count += chunk.byteLength
        if (count > ref.bytes) throw Error()
        await fd.writeFile(chunk)
      }
      if (count !== ref.bytes) throw Error()
    } catch {
      signal.throwIfAborted()
      throw Error('附件读取或校验失败。')
    } finally {
      await fd.close()
    }
    const m = await probe(dir, 'clip', signal)
    m.stamp = ['attachment', ref.attachmentId, ref.bytes]
    return action(m, true)
  })
}
