import { excluded } from './policy.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { temporary } from './source.js'
import { probe } from './media.js'
import { daily, meter } from './budget.js'
import { analyze } from './astra.js'
import { describeKey, keyRefOf, resolveKey, route } from './route.js'

export function command(current, lifetime, ctx) {
  return {
    name: 'media',
    description: '查看媒体用量或用合成素材测试 Responses（测试会计费）',
    input: { hint: 'usage | credentials | test audio | test mixed | test adaptive' },
    recordInput: false,
    async handler({ rawInput, signal, agent }) {
      try {
        const cfg = current()
        if (excluded(ctx, cfg, agent)) throw Error('此预设或子代理禁用媒体命令。')
        const input = rawInput.trim()
        if (!input || input === 'usage') {
          const { date, rows, totalUSD } = daily()
          return {
            kind: 'success',
            text: [
              date + ' UTC+8  $' + totalUSD + ' / $' + cfg.dailyUSD,
              ...rows.map((r) =>
                [
                  r.provider,
                  r.model,
                  r.origin,
                  { pending: '待确认', estimated: '估算', reported: '上游回报' }[r.basis],
                  r.requests + ' 次',
                  '$' + r.usd,
                ].join(' · '),
              ),
            ].join('\n'),
          }
        }
        if (input === 'credentials') {
          const keyName = keyRefOf(cfg.provider)
          const info = await describeKey(ctx?.get?.('credentials'), keyName)
          return {
            kind: 'success',
            text: [
              cfg.provider + ' · ' + info.ref,
              'configured=' + info.configured,
              'source=' + info.source,
              'writable=' + info.writable,
            ].join(' · '),
          }
        }
        if (!/^test (audio|mixed|adaptive)$/.test(input))
          return { kind: 'error', text: '/media usage | credentials 或 /media test audio|mixed|adaptive' }
        const adaptive = input === 'test adaptive'
        if (!cfg.allowRemote || (adaptive && !cfg.allowAdaptive))
          throw Error('请先开启远程分析和对应的读片权限。')
        const audio = input === 'test audio'
        const tool = audio ? 'audio_listen' : 'video_watch'
        const target = route(cfg, tool)
        const abort = AbortSignal.any([signal, lifetime(), AbortSignal.timeout(120000)].filter(Boolean))
        abort.throwIfAborted()
        const auth = await resolveKey(ctx?.get?.('credentials'), target.keyName)
        abort.throwIfAborted()
        const remote = { ...target, ...auth }
        return await temporary(async (dir) => {
          const file = audio ? 'signal.wav' : 'clip.mp4'
          const video = audio
            ? []
            : ['-f', 'lavfi', '-i', 'color=c=blue:size=160x90:rate=10', '-c:v', 'mpeg4', '-c:a', 'aac']
          await promisify(execFile)(
            'ffmpeg',
            [
              '-nostdin',
              '-v',
              'error',
              '-f',
              'lavfi',
              '-i',
              'sine=frequency=440',
              ...video,
              '-t',
              '1',
              join(dir, file),
            ],
            { signal: abort, env: { PATH: process.env.PATH } },
          ).catch(() => {
            throw Error('无法生成测试媒体。')
          })
          const m = await probe(dir, file, abort)
          const plan = {
            tool,
            adaptive,
            start: 0,
            seconds: 1,
            frames: audio ? 0 : Math.min(2, cfg.maxFrames),
            focus: audio
              ? '简单描述声音。'
              : '请检查画面和音轨，描述颜色和声音。若能自主读片，请取 0 到 1 秒、1 FPS、同时获取音频。',
          }
          const { coverage, usage, observations } = await analyze(m, plan, {
            ...remote,
            maxOutput: cfg.maxOutput,
            meter: meter(cfg, 'test', remote.model),
          })
          const full = audio || (coverage.frames.length && coverage.audio.length)
          return {
            kind: full ? 'success' : 'error',
            text: [
              full ? '协议完成，请核对观察' : '仅部分模态返回',
              remote.model,
              observations,
              JSON.stringify({ coverage, usage }),
            ].join('\n'),
          }
        })
      } catch (e) {
        return {
          kind: 'error',
          text: e.code || e.name === 'AbortError' ? '测试已中止或本地服务不可用。' : e.message,
        }
      }
    },
  }
}
