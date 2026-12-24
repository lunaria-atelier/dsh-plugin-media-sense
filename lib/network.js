// Media ingress is independent of the model endpoint. Only connect to a
// validated IPv4 literal, preserving the original Host, TLS SNI and certificate.
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import dns from 'node:dns/promises'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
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
  netease: ['music.163.com', 'y.music.163.com', '163cn.tv'],
  qqmusic: ['y.qq.com'],
}
const shortHosts = new Set(['b23.tv', '163cn.tv'])
// QQ Music app shares come from numbered hosts such as c6.y.qq.com. They are
// short links, admitted by the y.qq.com entry rather than listed one by one.
const qqShortHost = /^c\d?\.y\.qq\.com$/
const isShortHost = (host) => shortHosts.has(host) || qqShortHost.test(host)
const platformOf = (host) =>
  qqShortHost.test(host) ? 'qqmusic' : Object.keys(platforms).find((k) => platforms[k].includes(host))
export const defaultHosts = Object.values(platforms).flat().join(',')
const builtInHosts = new Set(defaultHosts.split(','))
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
  netease: ['music.163.com', '163cn.tv', 'music.126.net'],
  qqmusic: ['y.qq.com', 'qqmusic.qq.com'],
}
const matches = (name, platform) =>
  domains[platform].some((d) => name === d || name.endsWith('.' + d))
const allowsPlatformHost = (name, platform, allowedHosts = []) =>
  (platform && matches(name, platform)) || allowedHosts.includes(name)
const phaseNames = {
  entry: '入口校验',
  dns: 'DNS 解析',
  redirect: '短链跳转',
  download_redirect: '下载跳转',
  metadata: '元数据获取',
  download: '媒体下载',
}
const fakeIp = new net.BlockList()
fakeIp.addSubnet('198.18.0.0', 15)
const unsafeHost = /(^|\.)(localhost|local|internal|lan|home|arpa)$/
const displayHost = (host) => {
  const value = String(host || '').toLowerCase()
  return /^[a-z0-9.-]+$/.test(value) && value.includes('.') && !net.isIP(value) && !unsafeHost.test(value)
    ? value
    : ''
}
export class MediaNetworkError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'MediaNetworkError'
    this.stage = details.stage
    this.host = details.host
    this.code = details.code
    this.reason = details.reason
  }
}
const failure = (stage, reason, host, code) => {
  const shownHost = displayHost(host)
  const label = phaseNames[stage] || '网络'
  return new MediaNetworkError(
    `${label}阶段失败${shownHost ? `（${shownHost}）` : ''}：${reason}`,
    { stage, host: shownHost || undefined, code, reason },
  )
}
const denied = (stage = 'entry', host) =>
  failure(stage, '网络媒体地址、域名或目标 IP 不在允许范围。', host, 'POLICY')
export async function pin(host, lookup = dns.resolve4, stage = 'dns') {
  if (
    !/^[a-z0-9.-]+$/.test(host) ||
    !host.includes('.') ||
    net.isIP(host) ||
    /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host)
  )
    throw denied(stage, host)
  let addresses
  try {
    addresses = await lookup(host)
  } catch {
    throw failure(stage, 'DNS 查询失败或域名没有可用的公网 IPv4。', host, 'DNS')
  }
  if (!Array.isArray(addresses) || !addresses.length)
    throw failure(stage, 'DNS 查询没有返回可用的公网 IPv4。', host, 'DNS')
  if (addresses.some((ip) => !net.isIPv4(ip)))
    throw failure(stage, 'DNS 解析结果包含非 IPv4 地址，已拒绝访问。', host, 'DNS_POLICY')
  if (addresses.some((ip) => fakeIp.check(ip)))
    throw failure(
      stage,
      '检测到 Fake-IP 保留网段（198.18.0.0/15），常见于 Stash 或 Clash 的 Fake-IP 模式。请为该域名启用真实 DNS，或加入 Fake-IP 排除列表后重试。',
      host,
      'FAKE_IP',
    )
  if (addresses.some((ip) => restricted.check(ip)))
    throw failure(stage, 'DNS 解析结果是内网或保留地址，不在允许范围，已拒绝访问。', host, 'DNS_POLICY')
  return addresses[0]
}

function parse(value, base, stage = 'entry') {
  let u
  try {
    u = URL.parse(value, base)
  } catch {
    throw failure(stage, '链接格式无效。', undefined, 'URL')
  }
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
    throw denied(stage, u?.hostname)
  return unhash(u)
}

// NetEase web links keep the song route in the fragment (/#/song?id=1), so lift
// it into the path before the fragment is discarded.
export function unhash(u) {
  if (platforms.netease.includes(u.hostname) && u.pathname === '/' && /^#\/(m\/)?song\/?\?/.test(u.hash))
    u = new URL(u.hash.slice(1), u.origin)
  u.hash = ''
  return u
}

const isNeteaseSong = (u) =>
  /^\/(m\/)?song\/?$/.test(u.pathname) && /^\d+$/.test(u.searchParams.get('id') || '')

// The app shares ryqq_v2 pages and older links use /n/yqq, but yt-dlp only
// reads /n/ryqq.
const qqSongId = (u) => {
  // Phone shares redirect here first. Reading songmid now avoids further hops
  // that depend on the User-Agent.
  if (u.hostname === 'i.y.qq.com' && u.pathname === '/v8/playsong.html')
    return /^[0-9a-z]+$/i.exec(u.searchParams.get('songmid') || '')?.[0]
  if (u.hostname !== 'y.qq.com') return
  const match =
    /^\/n\/(?:ryqq(?:_v2)?\/songDetail\/([0-9a-z]+)|yqq\/song\/([0-9a-z]+)\.html)\/?$/i.exec(
      u.pathname,
    )
  return match?.[1] ?? match?.[2]
}

const bilibiliShareParams = new Set([
  'bbid',
  'bsource',
  'buvid',
  'buvid3',
  'from_spmid',
  'is_story_h5',
  'launch_id',
  'mid',
  'msource',
  'plat_id',
  'session_id',
  'share_from',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_source',
  'share_tag',
  'share_times',
  'spm_id_from',
  'timestamp',
  'unique_k',
  'up_id',
  'vd_source',
])
const cleanPlatformUrl = (url, platform) => {
  const u = new URL(url.href)
  u.hash = ''
  if (platform === 'bilibili') {
    for (const key of [...u.searchParams.keys()])
      if (bilibiliShareParams.has(key.toLowerCase())) u.searchParams.delete(key)
  }
  // Share links carry the sharer's user id. Only the song id selects the media.
  if (platform === 'netease' && isNeteaseSong(u))
    return new URL('https://music.163.com/song?id=' + u.searchParams.get('id'))
  const mid = platform === 'qqmusic' && qqSongId(u)
  if (mid) return new URL('https://y.qq.com/n/ryqq/songDetail/' + mid)
  return u
}
export function networkSource(value, cfg, context) {
  const auto = context.origin === 'auto'
  if (!(auto ? cfg.proactiveNetwork : cfg.allowNetwork))
    throw failure('entry', '此轮网络媒体获取未开启。', undefined, 'DISABLED')
  const u = parse(value, undefined, 'entry')
  if (!auto && !context.urls?.has(u.href))
    throw failure(
      'entry',
      '只可获取本轮用户分享的完整链接，跨轮请使用 media_id。',
      u.hostname,
      'AUTHORIZATION',
    )
  const platform = platformOf(u.hostname)
  const hosts = cfg.mediaHosts
    .toLowerCase()
    .split(/[,，\s]+/)
    .filter(Boolean)
  const listed = hosts.includes(u.hostname)
  if (!listed && !(qqShortHost.test(u.hostname) && hosts.includes('y.qq.com')))
    throw denied('entry', u.hostname)
  if (platform) u.protocol = 'https:'
  return {
    url: cleanPlatformUrl(u, platform).href,
    platform,
    hosts,
    extraHosts: hosts.filter((host) => !builtInHosts.has(host)),
  }
}

async function request(
  u,
  source,
  signal,
  headers = {},
  stage = 'download',
  allowDynamicCdn = false,
) {
  const host = u.hostname
  if (allowDynamicCdn) {
    if (u.protocol !== 'https:')
      throw failure(stage, '平台媒体跳转至外部 CDN 必须使用 HTTPS。', host, 'HTTPS_REQUIRED')
  } else if (
    source.platform
      ? !allowsPlatformHost(host, source.platform, source.extraHosts)
      : !source.hosts.includes(host)
  ) {
    throw denied(stage, host)
  }
  const address = await pin(host, dns.resolve4, stage)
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
  let res
  try {
    ;[res] = await once(req, 'response')
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw failure(
      stage,
      error?.message === 'timeout' ? '连接超时。' : '连接失败或请求被拒绝。',
      host,
      error?.message === 'timeout' ? 'TIMEOUT' : 'REQUEST',
    )
  }
  // A timeout or cancellation can also fire after the headers arrived.
  req.on('error', () => res.destroy())
  return res
}

async function get(url, source, signal, headers = {}, short = false) {
  const initialStage = short ? 'redirect' : 'download'
  let stage = initialStage
  let dynamicCdn = false
  let u = parse(url, undefined, stage)
  for (let i = 0; i <= 5; i++) {
    const res = await request(u, source, signal, headers, stage, dynamicCdn)
    if (res.statusCode === 200 && !short) return res
    if (res.statusCode === 200 && short) {
      res.destroy()
      return cleanPlatformUrl(u, source.platform).href
    }
    const status = res.statusCode
    const location = res.headers.location
    res.destroy()
    const redirectStage = short ? 'redirect' : 'download_redirect'
    if (![301, 302, 303, 307, 308].includes(status) || !location)
      throw failure(
        [301, 302, 303, 307, 308].includes(status) ? redirectStage : stage,
        '媒体服务器拒绝访问或链接已过期。',
        u.hostname,
        'HTTP',
      )
    const next = parse(location, u, redirectStage)
    // A short link only picks the page to extract, so upgrade its http:// target.
    const page =
      short &&
      (platformOf(next.hostname) === source.platform ||
        (source.platform === 'qqmusic' && qqSongId(next)))
    if (page) next.protocol = 'https:'
    if (u.protocol === 'https:' && next.protocol !== 'https:')
      throw failure(redirectStage, '禁止从 HTTPS 降级到 HTTP。', next.hostname, 'DOWNGRADE')
    const allowed = source.platform
      ? allowsPlatformHost(next.hostname, source.platform, source.extraHosts)
      : source.hosts.includes(next.hostname)
    if (!allowed) {
      if (short || !source.platform) throw denied(redirectStage, next.hostname)
      if (next.protocol !== 'https:')
        throw failure(
          redirectStage,
          '平台媒体跳转至外部 CDN 必须使用 HTTPS。',
          next.hostname,
          'HTTPS_REQUIRED',
        )
      dynamicCdn = true
    } else {
      dynamicCdn = false
    }
    if (page && !isShortHost(next.hostname)) {
      await pin(next.hostname, dns.resolve4, redirectStage)
      return cleanPlatformUrl(next, source.platform).href
    }
    u = next
    stage = redirectStage
  }
  throw failure(stage, '重定向过多，已停止继续请求。', u.hostname, 'REDIRECT_LIMIT')
}

// yt-dlp is used for metadata only. Its HTTPS connections pass through a
// short-lived CONNECT proxy with the same address policy. No plaintext proxying.
export async function withProxy(platform, signal, action, allowedHosts = []) {
  const sockets = new Set()
  let proxyFailure
  const proxy = http.createServer((req, res) => {
    // yt-dlp's NetEase song API is hardcoded to http://. Accept that one request
    // shape on loopback and send it upstream over HTTPS, never in plaintext.
    const u = URL.parse(req.url)
    if (
      platform !== 'netease' ||
      req.method !== 'GET' ||
      u?.protocol !== 'http:' ||
      u.host !== 'music.163.com' ||
      u.username ||
      u.password ||
      !u.pathname.startsWith('/api/')
    )
      return res.writeHead(403).end()
    u.protocol = 'https:'
    forward(u, req, res).catch((error) => {
      proxyFailure =
        error instanceof MediaNetworkError
          ? error
          : failure('metadata', '平台代理连接失败。', u.hostname, 'PROXY')
      res.destroy()
    })
  })
  async function forward(u, req, res) {
    const ip = await pin(u.hostname, dns.resolve4, 'metadata')
    if (res.destroyed || !proxy.listening || signal.aborted) return res.destroy()
    const headers = { ...req.headers, host: u.host }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    const upstream = https.get(u, {
      agent: false,
      autoSelectFamily: false,
      family: 4,
      signal,
      headers,
      lookup: (_host, _opts, cb) => cb(null, ip, 4),
    })
    upstream.setTimeout(15000, () => upstream.destroy(Error('timeout')))
    res.on('close', () => upstream.destroy())
    const [reply] = await once(upstream, 'response')
    upstream.on('error', () => reply.destroy())
    res.writeHead(reply.statusCode, reply.headers)
    await pipeline(reply, res)
  }
  function track(socket) {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => sockets.delete(socket))
  }
  proxy.on('connection', track)
  proxy.on('connect', async (req, client, head) => {
    try {
      const host = /^([a-z0-9.-]+):443$/.exec(req.url)?.[1]
      if (!host || !allowsPlatformHost(host, platform, allowedHosts))
        throw denied('metadata', host)
      const ip = await pin(host, dns.resolve4, 'metadata')
      if (client.destroyed || !proxy.listening || signal.aborted) return client.destroy()
      const upstream = net.connect(443, ip)
      track(upstream)
      upstream.on('close', () => client.destroy())
      client.on('close', () => upstream.destroy())
      await once(upstream, 'connect')
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    } catch (error) {
      proxyFailure =
        error instanceof MediaNetworkError
          ? error
          : failure('metadata', '平台代理连接失败。', undefined, 'PROXY')
      client.destroy()
    }
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    try {
      return await action('http://127.0.0.1:' + proxy.address().port)
    } catch (error) {
      if (error instanceof MediaNetworkError) throw error
      if (proxyFailure) throw proxyFailure
      throw failure('metadata', '平台元数据请求失败。', undefined, 'METADATA')
    }
  } finally {
    proxy.close()
    for (const socket of sockets) socket.destroy()
  }
}

const env = () => ({ PATH: process.env.PATH })
const audioTrack = (f) => f.acodec !== 'none' && (f.acodec || f.vcodec === 'none')
const videoTrack = (f) => f.vcodec !== 'none' && (f.vcodec || f.acodec === 'none')

function trackPlans(info, platform, audioOnly, allowedHosts = []) {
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
      allowsPlatformHost(u.hostname, platform, allowedHosts) &&
      ['http', 'https'].includes(f.protocol) &&
      !f.has_drm &&
      !f.fragments
    )
  })
  const audioList = formats.filter((f) => audioTrack(f) && !videoTrack(f)).reverse()
  const avList = formats.filter((f) => audioTrack(f) && videoTrack(f) && f.height <= 720).reverse()
  const vList = formats.filter((f) => videoTrack(f) && !audioTrack(f) && f.height <= 720).reverse()
  const bothList = formats.filter((f) => audioTrack(f) && videoTrack(f)).reverse()
  const unique = (items) => [...new Set(items)].slice(0, 4)
  if (audioOnly || !formats.some(videoTrack))
    return unique([...audioList, ...avList, ...bothList]).map((f) => [f])
  const plans = []
  for (const f of avList.slice(0, 4)) plans.push([f])
  if (vList.length && audioList.length) {
    const seen = new Set()
    const pushPair = (v, a) => {
      const key = `${v.url}\0${a.url}`
      if (seen.has(key) || plans.length >= 4) return
      seen.add(key)
      plans.push([v, a])
    }
    pushPair(vList[0], audioList[0])
    for (const a of audioList.slice(1, 3)) pushPair(vList[0], a)
    for (const v of vList.slice(1, 3)) pushPair(v, audioList[0])
  }
  for (const f of bothList.slice(0, 4)) if (plans.length < 4) plans.push([f])
  if (!plans.length) {
    const fallback = vList[0] || formats.find((f) => videoTrack(f) && !audioTrack(f))
    if (fallback) plans.push([fallback])
  }
  return plans
}

export function tracks(info, platform, audioOnly, allowedHosts = []) {
  return trackPlans(info, platform, audioOnly, allowedHosts)[0] || []
}

export async function inspect(source, dir, signal) {
  const { platform, url } = source
  if (!platform) return null
  const link = isShortHost(new URL(url).hostname)
    ? await get(
        url,
        source,
        signal,
        { 'User-Agent': 'Mozilla/5.0 (compatible; MediaSense/0.3)' },
        true,
      )
    : url
  if (platform === 'netease' && !isNeteaseSong(new URL(link)))
    throw failure(
      'entry',
      '仅支持网易云单曲链接，短链可能已失效或指向歌单等页面。',
      new URL(url).hostname,
      'UNSUPPORTED',
    )
  if (platform === 'qqmusic' && !qqSongId(new URL(link)))
    throw failure(
      'entry',
      '仅支持 QQ 音乐单曲链接，短链可能已失效或指向歌单等页面。',
      new URL(url).hostname,
      'UNSUPPORTED',
    )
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
      if (e instanceof MediaNetworkError) throw e
      const host = new URL(link).hostname
      const known = platformFailures[platform]?.(String(e.stderr || ''))
      if (known) throw failure('metadata', known[1], host, known[0])
      throw failure(
        'metadata',
        e.code === 'ENOENT'
          ? '请将 yt-dlp 加入 DSH 服务 PATH。'
          : 'yt-dlp 解析失败，请检查版本、网络、区域限制或公开访问权限。',
        host,
        e.code === 'ENOENT' ? 'YT_DLP_MISSING' : 'METADATA',
      )
    }
  }, source.extraHosts)
  const mediaPlans = trackPlans(data, platform, false, source.extraHosts)
  const available = mediaPlans[0] || []
  if (!available.length) throw new MediaNetworkError('没有可用的直连媒体轨道。')
  // Retain only selected tracks (plus fallback mirror candidates). Full extractor
  // output can include large descriptions, subtitles, and expiring URLs for hundreds of formats.
  const audioPlans = trackPlans(data, platform, true, source.extraHosts)
  const retained = new Set([...mediaPlans.flat(), ...audioPlans.flat()])
  const formats = (data.formats || [data]).filter((f) => retained.has(f))
  const preview = platform === 'netease' && previewSeconds(audioPlans, Number(data.duration))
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
      ...(preview && {
        duration_seconds: preview,
        preview_only: true,
        full_duration_seconds: Number(data.duration),
        notice: `仅取得约 ${preview} 秒试听片段（常见于 VIP 曲目），不是全曲。时间以片段开头为 0，不对应原曲位置。`,
      }),
    },
  }
}

function neteaseFailure(stderr) {
  if (stderr.includes('No media links found'))
    return ['UNAVAILABLE', '该曲目没有可播放链接，常见于版权下架、付费限制或地区限制，不是网络故障。']
  if (stderr.includes('list index out of range'))
    return ['NOT_FOUND', '没有找到这首歌曲，请检查链接中的歌曲 ID。']
}

function qqmusicFailure(stderr) {
  // yt-dlp reports this whenever no anonymous link comes back, including for
  // song ids that do not exist, so do not claim the song is VIP-only.
  if (stderr.includes('only available for registered users'))
    return [
      'LOGIN_REQUIRED',
      '该曲目没有匿名可用的播放链接，常见于需要登录或绿钻 VIP、版权或地区限制，歌曲 ID 无效时也会如此，不是网络故障。本插件不做登录；可在 B 站查找同名版本。',
    ]
}

const platformFailures = { netease: neteaseFailure, qqmusic: qqmusicFailure }

// yt-dlp reports the full song length even when NetEase only serves a trial clip,
// so compare it with the length implied by each file's size and bitrate.
function previewSeconds(plans, duration) {
  const lengths = plans.flat().map((f) => (f.filesize * 8) / (f.abr * 1000))
  // Require a clear gap: bitrate rounding alone must not turn a short song into a trial.
  const trial = (n) => n > 0 && n < duration * 0.8 && duration - n >= 10
  if (!duration || !lengths.length || !lengths.every(trial)) return
  return Math.floor(Math.max(...lengths))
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
    throw failure(
      'download',
      '下载超出限制，或链接返回网页而非媒体。',
      new URL(track.url).hostname,
      'CONTENT',
    )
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

const retryableCodes = new Set([
  'FAKE_IP',
  'DNS',
  'DNS_POLICY',
  'TIMEOUT',
  'REQUEST',
  'HTTP',
  'POLICY',
  'DOWNGRADE',
  'HTTPS_REQUIRED',
  'REDIRECT_LIMIT',
])

export async function acquire(source, info, dir, audioOnly, limit, signal) {
  const plans = info
    ? trackPlans(info.data, source.platform, audioOnly, source.extraHosts)
    : [[source]]
  if (!plans.length) throw new MediaNetworkError('没有合适的媒体轨道。')
  const out = join(dir, 'clip')
  const quota = { left: limit }
  let firstError
  let list
  for (const candidate of plans) {
    const created = []
    try {
      for (const [i, f] of candidate.entries()) {
        const dest = candidate.length === 1 ? out : join(dir, 'part' + i)
        created.push(dest)
        await download(f, source, dest, signal, quota)
      }
      list = candidate
      break
    } catch (error) {
      await Promise.all(created.map((p) => rm(p, { force: true }).catch(() => {})))
      if (
        signal.aborted ||
        !(error instanceof MediaNetworkError) ||
        !retryableCodes.has(error.code)
      )
        throw error
      firstError ??= error
    }
  }
  if (!list) throw firstError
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
