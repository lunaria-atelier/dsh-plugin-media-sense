import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const run = promisify(execFile)
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,flac,ogg,aac,aiff'
const input = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', formats]

async function decode(bin, args, signal) {
  try {
    const { stdout } = await run(bin, args.map(String), {
      encoding: 'buffer',
      maxBuffer: 24 * 1024 ** 2,
      timeout: 30000,
      signal,
      env: { PATH: process.env.PATH },
      windowsHide: true,
    })
    if (!stdout.length) throw Error()
    return stdout
  } catch (e) {
    signal.throwIfAborted()
    if (e.code === 'ENOENT') throw Error('找不到 FFmpeg 或 ffprobe，请检查 DSH 服务 PATH。')
    throw Error('本地媒体解码失败，请检查格式、时间范围和文件权限。')
  }
}

export async function probe(root, file, signal) {
  if (!root || !path.isAbsolute(root)) throw Error('请先配置绝对路径 mediaRoot。')
  if (
    typeof file !== 'string' ||
    !file ||
    path.isAbsolute(file) ||
    /[:\x00-\x1f\\]/.test(file) ||
    file.split('/').includes('..')
  )
    throw Error('仅接受媒体目录内的相对路径。')
  const base = await realpath(root).catch(() => null)
  if (!base || base === path.parse(base).root) throw Error('无效的媒体目录。')
  const src = await realpath(path.join(base, file)).catch(() => null)
  if (!src || !src.startsWith(base + path.sep)) throw Error('文件不存在或越界。')
  if (path.relative(base, src).split(path.sep).includes('.dsh-im'))
    throw Error('IM 附件请使用本轮清单原始路径或 attachment:1。')
  const info = await stat(src).catch(() => null)
  if (!info?.isFile()) throw Error('需要普通文件。')
  const data = JSON.parse(
    await decode(
      'ffprobe',
      [...input, '-show_streams', '-show_format', '-of', 'json', src],
      signal,
    ),
  )
  const { meta, video } = metadata(data)
  return {
    src,
    meta,
    index: video?.index,
    stamp: [src, info.ino, info.size, info.mtimeMs, info.ctimeMs],
    signal,
  }
}

function extract(m, start, args) {
  return decode(
    'ffmpeg',
    ['-nostdin', ...input, '-ss', start, '-i', m.src, ...args, 'pipe:1'],
    m.signal,
  )
}

export async function sound(m, start, length) {
  if (!m.meta.has_audio) throw Error('没有音轨。')
  const pcm = await extract(m, start, [
    '-t',
    length,
    '-map',
    '0:a:0',
    '-ac',
    '1',
    '-ar',
    '24000',
    '-f',
    's16le',
  ])
  if (pcm.length < 600) throw Error('音轨过短。')
  // A seekless FFmpeg WAV pipe has unknown RIFF lengths. Write exact sizes.
  const h = Buffer.alloc(44)
  h.write('RIFF')
  h.writeUInt32LE(36 + pcm.length, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(24000, 24)
  h.writeUInt32LE(48000, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(pcm.length, 40)
  return {
    url: 'data:audio/wav;base64,' + Buffer.concat([h, pcm]).toString('base64'),
    length: Math.min(length, pcm.length / 48000),
  }
}

export async function frame(m, at, end, options = {}) {
  const { width, height } = m.meta
  const { crop, size } = options
  const filters = []
  if (crop) {
    const { x, y, width: w, height: h } = crop
    if (
      ![x, y, w, h].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      w < 1 ||
      h < 1 ||
      x + w > width ||
      y + h > height
    )
      throw Error('无效裁切范围。')
    filters.push('crop=' + [w, h, x, y].join(':') + ':exact=1')
  }
  if (size) {
    if (
      ![size.width, size.height].every((x) => Number.isInteger(x) && x > 0 && x <= 1024) ||
      size.width * size.height > 524288
    )
      throw Error('帧尺寸超出预算。')
    filters.push('scale=' + size.width + ':' + size.height)
  } else filters.push('scale=640:640:force_original_aspect_ratio=decrease')
  const bytes = await extract(m, at, [
    '-t',
    end - at,
    '-map',
    '0:' + m.index,
    '-frames:v',
    '1',
    '-vf',
    filters.join(','),
    '-q:v',
    '4',
    '-c:v',
    'mjpeg',
    '-f',
    'image2pipe',
  ])
  return 'data:image/jpeg;base64,' + bytes.toString('base64')
}

export function metadata(data) {
  const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = data.streams.some((s) => s.codec_type === 'audio')
  const primary = Number(data.format?.duration)
  const durations = data.streams
    .filter((s) => s.codec_type === 'audio' || s === video)
    .map((s) => Number(s.duration))
    .filter((v) => Number.isFinite(v) && v > 0)
  const duration = Number.isFinite(primary) && primary > 0 ? primary : Math.max(0, ...durations)
  if (!(duration > 0 && Number.isFinite(duration)) || (!audio && !video))
    throw Error('没有可用的音视频轨或时长。')
  const meta = { duration_seconds: duration, has_audio: audio }
  const audioLength = Number(data.streams.find((s) => s.codec_type === 'audio')?.duration)
  if (audio && audioLength > 0 && Number.isFinite(audioLength))
    meta.audio_duration_seconds = Math.min(duration, audioLength)
  if (video) {
    const rate = (value) => {
      const [n, d = 1] = String(value ?? '')
        .split('/')
        .map(Number)
      return n > 0 && d > 0 && Number.isFinite(n / d) ? n / d : 0
    }
    const rotate = video.side_data_list?.find((s) => s.rotation != null)?.rotation || 0
    const swap = Math.abs(rotate) % 180 === 90
    Object.assign(meta, {
      width: swap ? video.height : video.width,
      height: swap ? video.width : video.height,
      source_fps: rate(video.avg_frame_rate) || rate(video.r_frame_rate),
    })
  }
  return { meta, video }
}
