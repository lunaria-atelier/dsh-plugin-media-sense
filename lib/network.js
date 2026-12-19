// Media ingress is independent of the model endpoint. Only connect to a
// validated IPv4 literal, preserving the original Host, TLS SNI and certificate.
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import dns from 'node:dns/promises'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const restricted = new net.BlockList()
for (const entry of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [ip, bits] = entry.split('/')
  restricted.addSubnet(ip, Number(bits))
}

const platforms = {
  youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'],
  bilibili: ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'b23.tv'],
  soundcloud: ['soundcloud.com', 'www.soundcloud.com', 'on.soundcloud.com', 'm.soundcloud.com'],
}
export const defaultHosts = Object.values(platforms).flat().join(',')
const domains = {
  youtube: [
    'youtube.com',
    'youtu.be',
    'googlevideo.com',
    'ytimg.com',
    'youtubei.googleapis.com',
    'youtube-nocookie.com',
  ],
  bilibili: [
    'bilibili.com',
    'b23.tv',
    'bilivideo.com',
    'bilivideo.cn',
    'hdslb.com',
    'biliapi.net',
    'biliapi.com',
  ],
  soundcloud: ['soundcloud.com', 'sndcdn.com'],
}
const matches = (name, platform) =>
  domains[platform].some((d) => name === d || name.endsWith('.' + d))
export class MediaNetworkError extends Error {}
const denied = () => new MediaNetworkError('网络媒体地址、域名或目标 IP 不在允许范围。')
export async function pin(host, lookup = dns.resolve4) {
  if (
    !/^[a-z0-9.-]+$/.test(host) ||
    !host.includes('.') ||
    net.isIP(host) ||
    /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host)
  )
    throw denied()
  const addresses = await lookup(host).catch(() => [])
  if (!addresses.length || addresses.some((ip) => !net.isIPv4(ip) || restricted.check(ip)))
    throw denied()
  return addresses[0]
}

function parse(value, base) {
  const u = URL.parse(value, base)
  if (
    !u ||
    !['https:', 'http:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.port ||
    u.href.length > 8192 ||
    net.isIP(u.hostname) ||
    u.hostname.includes(':')
  )
    throw denied()
  u.hash = ''
  return u
}
export function networkSource(value, cfg, context) {
  const auto = context.origin === 'auto'
  if (!(auto ? cfg.proactiveNetwork : cfg.allowNetwork))
    throw new MediaNetworkError('此轮网络媒体获取未开启。')
  const u = parse(value)
  if (!auto && !context.urls?.has(u.href))
    throw new MediaNetworkError('只可获取本轮用户分享的完整链接，跨轮请使用 media_id。')
  const platform = Object.keys(platforms).find((k) => platforms[k].includes(u.hostname))
  const hosts = cfg.mediaHosts
    .toLowerCase()
    .split(/[,，\s]+/)
    .filter(Boolean)
  if (!hosts.includes(u.hostname)) throw denied()
  if (platform) u.protocol = 'https:'
  return { url: u.href, platform, hosts }
}

async function request(u, source, signal, headers = {}) {
  const host = u.hostname
  if (source.platform ? !matches(host, source.platform) : !source.hosts.includes(host))
    throw denied()
  const address = await pin(host)
  signal.throwIfAborted()
  const req = (u.protocol === 'https:' ? https : http).get(u, {
    agent: false,
    autoSelectFamily: false,
    family: 4,
    signal,
    headers,
    lookup: (_host, _opts, cb) => cb(null, address, 4),
  })
  req.setTimeout(15000, () => req.destroy(Error('timeout')))
  const [res] = await once(req, 'response')
  // A timeout or cancellation can also fire after the headers arrived.
  req.on('error', () => res.destroy())
  return res
}

async function get(url, source, signal, headers = {}, short = false) {
  let u = parse(url)
  for (let i = 0; i <= 5; i++) {
    const res = await request(u, source, signal, headers)
    if (res.statusCode === 200 && !short) return res
    res.destroy()
    if (![301, 302, 303, 307, 308].includes(res.statusCode) || !res.headers.location)
      throw new MediaNetworkError('媒体服务器拒绝访问或链接已过期。')
    const next = parse(res.headers.location, u)
    if (u.protocol === 'https:' && next.protocol !== 'https:') throw denied()
    if (short && platforms.bilibili.includes(next.hostname) && next.hostname !== 'b23.tv')
      return next.href
    u = next
  }
  throw new MediaNetworkError('重定向过多。')
}

// yt-dlp is used for metadata only. Its HTTPS connections pass through a
// short-lived CONNECT proxy with the same address policy. No plaintext proxying.
export async function withProxy(platform, signal, action) {
  const sockets = new Set()
  const proxy = http.createServer((_req, res) => res.writeHead(403).end())
  function track(socket) {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => sockets.delete(socket))
  }
  proxy.on('connection', track)
  proxy.on('connect', async (req, client, head) => {
    try {
      const host = /^([a-z0-9.-]+):443$/.exec(req.url)?.[1]
      if (!host || !matches(host, platform)) throw denied()
      const ip = await pin(host)
      if (client.destroyed || !proxy.listening || signal.aborted) return client.destroy()
      const upstream = net.connect(443, ip)
      track(upstream)
      upstream.on('close', () => client.destroy())
      client.on('close', () => upstream.destroy())
      await once(upstream, 'connect')
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    } catch {
      client.destroy()
    }
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    return await action('http://127.0.0.1:' + proxy.address().port)
  } finally {
    proxy.close()
    for (const socket of sockets) socket.destroy()
  }
}

const env = () => ({ PATH: process.env.PATH })
const audioTrack = (f) => f.acodec !== 'none' && (f.acodec || f.vcodec === 'none')
const videoTrack = (f) => f.vcodec !== 'none' && (f.vcodec || f.acodec === 'none')

export function tracks(info, platform, audioOnly) {
  if (
    info._type === 'playlist' ||
    info.entries ||
    info.is_live ||
    info.is_upcoming ||
    info.live_status === 'is_upcoming' ||
    info.has_drm
  )
    throw new MediaNetworkError('不支持合集、直播、预约或受保护的媒体。')
  const formats = (info.formats || [info]).filter((f) => {
    const u = URL.parse(f.url)
    return (
      u &&
      ['http:', 'https:'].includes(u.protocol) &&
      !u.port &&
      !u.username &&
      !u.password &&
      matches(u.hostname, platform) &&
      ['http', 'https'].includes(f.protocol) &&
      !f.has_drm &&
      !f.fragments
    )
  })
  const a = formats.findLast((f) => audioTrack(f) && !videoTrack(f))
  const av = formats.findLast((f) => audioTrack(f) && videoTrack(f) && f.height <= 720)
  const v = formats.findLast((f) => videoTrack(f) && !audioTrack(f) && f.height <= 720)
  const both = formats.findLast((f) => audioTrack(f) && videoTrack(f))
  if (audioOnly || !formats.some(videoTrack)) return [a || av || both].filter(Boolean)
  if (av) return [av]
  if (v && a) return [v, a]
  if (both) return [both]
  return [v || formats.find((f) => videoTrack(f) && !audioTrack(f))].filter(Boolean)
}

export async function inspect(source, dir, signal) {
  const { platform, url } = source
  if (!platform) return null
  const link =
    new URL(url).hostname === 'b23.tv'
      ? await get(
          url,
          source,
          signal,
          { 'User-Agent': 'Mozilla/5.0 (compatible; MediaSense/0.3)' },
          true,
        )
      : url
  const data = await withProxy(platform, signal, async (proxy) => {
    try {
      const { stdout } = await run(
        'yt-dlp',
        [
          '--ignore-config',
          '--no-plugin-dirs',
          '--no-remote-components',
          '--no-cache-dir',
          '--proxy',
          proxy,
          '--no-playlist',
          '--playlist-items',
          '1',
          '--skip-download',
          '--no-check-formats',
          '--socket-timeout',
          '12',
          '--retries',
          '0',
          '--extractor-retries',
          '0',
          '--dump-single-json',
          '--',
          link,
        ],
        {
          cwd: dir,
          env: env(),
          timeout: 45000,
          killSignal: 'SIGKILL',
          maxBuffer: 12 * 1024 ** 2,
          signal,
        },
      )
      return JSON.parse(stdout)
    } catch (e) {
      signal.throwIfAborted()
      throw new MediaNetworkError(
        e.code === 'ENOENT'
          ? '请将 yt-dlp 加入 DSH 服务 PATH。'
          : 'yt-dlp 解析失败，请检查版本、网络、区域限制或公开访问权限。',
      )
    }
  })
  const available = tracks(data, platform, false)
  if (!available.length) throw new MediaNetworkError('没有可用的直连媒体轨道。')
  // Retain only selected tracks. Full extractor output can include large
  // descriptions, subtitles, and expiring URLs for hundreds of formats.
  const formats = [...new Set([...available, ...tracks(data, platform, true)])]
  return {
    data: { formats },
    meta: {
      title: String(data.title || '').slice(0, 160),
      duration_seconds: Number(data.duration) || null,
      // Keep the metadata flags aligned with the same codec-presence rules
      // used by tracks(). Some yt-dlp formats omit vcodec on audio-only
      // entries. Treating an omitted value as video would make media_probe
      // advertise a visual stream that cannot be decoded.
      has_audio: available.some(audioTrack),
      has_video: available.some(videoTrack),
    },
  }
}

async function download(track, source, path, signal, quota) {
  const headers = {}
  for (const key of ['User-Agent', 'Referer', 'Origin']) {
    if (track.http_headers?.[key]) headers[key] = track.http_headers[key]
  }
  const res = await get(track.url, source, signal, headers)
  if (
    Number(res.headers['content-length']) > quota.left ||
    /^(text\/|application\/(json|xml))/i.test(res.headers['content-type'] || '')
  ) {
    res.destroy()
    throw new MediaNetworkError('下载超出限制，或链接返回网页而非媒体。')
  }
  await pipeline(
    res,
    async function* (chunks) {
      for await (const chunk of chunks) {
        quota.left -= chunk.length
        if (quota.left < 0) throw new MediaNetworkError('下载超出限制。')
        yield chunk
      }
    },
    createWriteStream(path, { flags: 'wx', mode: 0o600 }),
    { signal },
  )
}

export async function acquire(source, info, dir, audioOnly, limit, signal) {
  const list = info ? tracks(info.data, source.platform, audioOnly) : [source]
  if (!list.length) throw new MediaNetworkError('没有合适的媒体轨道。')
  const quota = { left: limit }
  const out = join(dir, 'clip')
  for (const [i, f] of list.entries())
    await download(f, source, list.length === 1 ? out : join(dir, 'part' + i), signal, quota)
  if (list.length > 1) {
    const opts = [
      '-protocol_whitelist',
      'file',
      '-format_whitelist',
      'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    ]
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        ...opts,
        '-i',
        'part0',
        ...opts,
        '-i',
        'part1',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c',
        'copy',
        '-f',
        'matroska',
        'clip',
      ],
      { cwd: dir, signal, timeout: 30000, env: env() },
    ).catch(() => {
      throw new MediaNetworkError('媒体轨道合并失败。')
    })
  }
}
