// Browser module loaded by DSH. Credentials stay in the host process.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-media-sense',
  factory(require) {
    const { createElement: h, useSyncExternalStore, useState } = require('react')
    const id = 'dsh-plugin-media-sense',
      ns = 'settings.' + id
    const labels = {
      allowNetwork: ['获取用户本轮分享的链接', 'Fetch links shared in this turn'],
      proactiveNetwork: ['允许主动联网获取媒体', 'Allow autonomous media fetching'],
      mediaHosts: ['入口域名白名单（逗号分隔）', 'Allowed entry hosts (comma-separated)'],
      maxDownloadMiB: ['单次下载 MiB', 'Download MiB'],
      maxCacheMiB: ['缓存总量 MiB', 'Cache MiB'],
      maxCacheMinutes: ['媒体保留分钟数', 'Retention in minutes'],
      mediaUSD: ['单份媒体累计', 'Per media session'],
      network: ['网络与续听', 'Network and resume'],
      netHint: [
        '网络获取与模型上传独立授权。平台链接需 yt-dlp。附件与下载暂存在本机，仅在此会话内续用。',
        'Fetching and model uploads have separate permissions. Platform links require yt-dlp. Attachments and downloads are cached locally for this session.',
      ],
      title: ['视听感知', 'Media Sense'],
      routing: ['模型与连接', 'Models and connection'],
      provider: ['提供商', 'Provider'],
      legacy: ['沿用 0.1 环境变量', 'Legacy environment'],
      defaultModel: ['默认模型', 'Default model'],
      audioModel: ['语音与环境声', 'Audio'],
      musicModel: ['音乐', 'Music'],
      videoModel: ['视频', 'Video'],
      inherit: ['跟随默认模型', 'Use default'],
      required: ['请输入网关模型 ID', 'Gateway model ID required'],
      credentials: ['服务环境变量', 'Host environment'],
      credStore: ['DSH 凭据服务', 'DSH credentials'],
      credChecking: ['正在读取凭据状态…', 'Checking credential status…'],
      credNone: ['未配置', 'Not configured'],
      credFile: ['已保存（本地凭据库）', 'Saved (credential store)'],
      credEnv: ['已配置（启动环境变量）', 'Configured (launch env)'],
      credDotenv: ['已配置（.env）', 'Configured (.env)'],
      credOther: ['已配置', 'Configured'],
      keyPlaceholder: ['输入新密钥（只写，不会写入配置文件）', 'Paste new API key (write-only)'],
      keyReplace: ['输入新密钥覆盖当前托管值', 'Enter a new key to replace stored value'],
      keySave: ['保存密钥', 'Save key'],
      keyUnset: ['移除托管值', 'Remove stored key'],
      keySaved: ['密钥已写入凭据库，下一次独立调用即生效。', 'Key stored. Active on the next call.'],
      keyRemoved: ['已移除托管密钥。', 'Stored key removed.'],
      keyBadChars: [
        '请只填写原始密钥（勿含空白、换行或 Bearer 前缀）。',
        'Enter the raw key only (no spaces or Bearer prefix).',
      ],
      keyFailed: [
        '凭据操作失败，请检查宿主凭据服务与文件权限。',
        'Credential update failed. Check host credential storage.',
      ],
      credHint: [
        '保存密钥立即生效，无需重启；切换提供商或模型后仍需点击底部保存。',
        'Key changes apply immediately without restart; still click Save below for provider/model edits.',
      ],
      hostEnvExtra: ['其余服务环境变量', 'Additional host environment'],
      access: ['媒体访问', 'Media access'],
      mediaRoot: ['本地媒体目录（绝对路径）', 'Media folder (absolute path)'],
      allowRemote: ['允许发送选段到所选端点', 'Send clips to the selected endpoint'],
      allowAdaptive: ['允许模型自主读片（多轮计费）', 'Allow adaptive reads (multiple requests)'],
      allowAttachments: [
        '读取本轮 DSH 与 dsh-im 附件',
        'Read DSH and dsh-im files in the current turn',
      ],
      attachmentHint: [
        '包含 Discord、QQ 等渠道的本地暂存文件。仅在可信会话中启用。',
        'Includes files staged locally by Discord, QQ and other channels. Enable only in trusted sessions.',
      ],
      isolation: ['会话隔离', 'Session isolation'],
      skipSubagents: ['对子代理禁用媒体工具', 'Disable media tools for subagents'],
      excludePresets: ['排除的预设 ID（逗号分隔）', 'Excluded preset IDs (comma-separated)'],
      presetHint: [
        '填写后，无法识别预设 ID 的会话也会被禁用。',
        'When set, sessions without a preset ID are also blocked.',
      ],
      proactive: ['主动唤醒权限', 'Autonomous turns'],
      proactiveHint: [
        '适用于定时、心跳及来源不明的回合。远程调用还需开启媒体访问并受预算限制。',
        'Applies to scheduled, heartbeat and unknown turns. Remote access and budget limits still apply.',
      ],
      proactiveProbe: ['本地探测', 'Local inspection'],
      proactiveMusic: ['听音乐', 'Music analysis'],
      proactiveAudio: ['听语音和环境声', 'Speech and sound analysis'],
      proactiveVideo: ['看视频', 'Video analysis'],
      dailyUSD: ['每日总额', 'Daily total'],
      sharedUSD: ['用户分享 / 次', 'Per shared clip'],
      autoUSD: ['自主调用 / 次', 'Per autonomous clip'],
      inputRate: ['估算输入价 / 百万 tokens', 'Estimated input / 1M tokens'],
      outputRate: ['估算输出价 / 百万 tokens', 'Estimated output / 1M tokens'],
      budget: ['软预算 · USD', 'Soft limits · USD'],
      usage: [
        '北京时间零点换日。发送 /media usage 查看回报、估算和待确认金额。',
        'Resets at midnight UTC+8. Use /media usage for reported, estimated and pending costs.',
      ],
      limits: ['处理上限', 'Processing limits'],
      maxAudioSeconds: ['音频秒数', 'Audio seconds'],
      maxVideoSeconds: ['视频秒数', 'Video seconds'],
      maxFrames: ['视频帧数', 'Frames'],
      maxCallsPerTurn: ['每轮调用次数', 'Calls per turn'],
      maxOutput: ['单次输出 tokens', 'Output tokens per request'],
      check: ['用合成素材测试（将产生 API 费用）', 'Test with synthetic media (billable)'],
      save: ['保存', 'Save'],
      cancel: ['放弃修改', 'Discard'],
      offline: ['等待配置连接…', 'Waiting for settings…'],
      saved: ['已保存', 'Saved'],
      failed: ['保存失败，请检查连接。', 'Save failed. Check your connection.'],
      conflict: ['配置已变化，请放弃草稿再编辑。', 'Settings changed. Discard and reload.'],
      invalid: ['检查模型 ID 和数值范围。', 'Check model ID and numeric limits.'],
    }
    const limits = {
      dailyUSD: [0, 1000],
      sharedUSD: [0, 1000],
      autoUSD: [0, 1000],
      inputRate: [0.01, 10000],
      outputRate: [0.01, 10000],
      maxAudioSeconds: [1, 360],
      maxVideoSeconds: [1, 90],
      maxFrames: [1, 16],
      maxCallsPerTurn: [1, 6],
      maxOutput: [128, 4096],
      mediaUSD: [0, 1000],
      maxDownloadMiB: [1, 512],
      maxCacheMiB: [1, 2048],
      maxCacheMinutes: [1, 180],
    }
    const keys = {
      openrouter: 'MEDIA_SENSE_OPENROUTER_KEY',
      magpie: 'MEDIA_SENSE_MAGPIE_ENDPOINT + MEDIA_SENSE_MAGPIE_KEY',
      openai: 'MEDIA_SENSE_OPENAI_KEY',
      legacy: 'MEDIA_SENSE_API_KEY · MEDIA_SENSE_ENDPOINT · MEDIA_SENSE_MODEL',
    }
    const refByProvider = {
      openrouter: 'MEDIA_SENSE_OPENROUTER_KEY',
      magpie: 'MEDIA_SENSE_MAGPIE_KEY',
      openai: 'MEDIA_SENSE_OPENAI_KEY',
      legacy: 'MEDIA_SENSE_API_KEY',
    }
    const allRefs = Object.values(refByProvider)
    const extraEnv = {
      magpie: 'MEDIA_SENSE_MAGPIE_ENDPOINT',
      legacy: 'MEDIA_SENSE_ENDPOINT · MEDIA_SENSE_MODEL',
    }
    const legalKey = /^[\x21-\x7E]+$/
    const styles = `
 .media-sense{max-width:820px;margin:auto;padding:14px 16px 30px;font-size:14px;line-height:1.5;color:inherit;overflow-wrap:anywhere}
 .media-sense section{border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent);padding:16px 0;display:grid;gap:12px}
 .media-sense h3{margin:0;font-size:15px;font-weight:600}
 .media-sense .ms-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(182px,100%),1fr));gap:12px}
 .media-sense .ms-cred{display:grid;gap:8px;padding:10px 12px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px}
 .media-sense .ms-cred-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}
 .media-sense .ms-cred-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
 .media-sense .ms-cred-row input{flex:1 1 200px}
 .media-sense .ms-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:color-mix(in srgb,currentColor 35%,transparent)}
 .media-sense .ms-dot.on{background:#168277}
 .media-sense .ms-dot.off{background:#c2410c}
 .media-sense label{min-width:0;display:grid;gap:5px;font-size:13px}
 .media-sense .ms-switch,.media-sense footer{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
 .media-sense :is(input:not([type=checkbox]),select,button){min-width:0;border:1px solid color-mix(in srgb,currentColor 22%,transparent);background:transparent;color:inherit;border-radius:8px;padding:8px 10px;font:inherit}
 .media-sense option{background:Canvas;color:CanvasText}
 .media-sense input[type=checkbox]{accent-color:#168277;width:17px;height:17px}
 .media-sense small{font-size:12px;opacity:.78}
 .media-sense footer{padding:14px 0;justify-content:flex-end}
 .media-sense footer span{margin-right:auto}
 .media-sense button{cursor:pointer}.media-sense button:disabled{opacity:.5;cursor:default}
 .media-sense button.ms-save{background:#08695e;color:white}
 `
    function apply(ctx) {
      const dict = (i) => Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v[i]]))
      ctx.effect(() => ctx.locale.register(ns, { zh: dict(0), en: dict(1) }), 'media-sense locale')
      const t = ctx.locale.bind(ns)
      const form = ctx.configForms.get('media-sense')
      const subscribe = (fn) => form.subscribe(fn),
        snapshot = () => form.getSnapshot()
      let credState = { available: false, views: {} }
      let remoteApi = null
      let seq = 0
      const credListeners = new Set()
      const notifyCreds = () => {
        for (const fn of credListeners) fn()
      }
      const subscribeCreds = (fn) => {
        credListeners.add(fn)
        return () => credListeners.delete(fn)
      }
      const credSnapshot = () => credState
      const refreshCreds = async () => {
        const currentApi = remoteApi
        if (!currentApi?.credentials?.describe) return
        const ticket = ++seq
        try {
          const res = await currentApi.credentials.describe(allRefs)
          if (remoteApi !== currentApi || ticket !== seq) return
          if (res?.ok === true) {
            credState = { available: true, views: res.value || {} }
          } else if (res?.error?.code === 'gateway/internal') {
            credState = { available: false, views: {} }
          }
          notifyCreds()
        } catch {
          if (remoteApi !== currentApi || ticket !== seq) return
          notifyCreds()
        }
      }
      ctx.inject?.(['remote', 'remote.credentials'], (child) => {
        child.effect(() => {
          remoteApi = child.remote
          credState = { available: true, views: {} }
          notifyCreds()
          void refreshCreds()
          const offUpdate = child.remote.$on?.('credentials/reference-updated', (ref) => {
            if (allRefs.includes(ref)) void refreshCreds()
          })
          const offReset = child.on?.('connection/reset', () => {
            void refreshCreds()
          })
          return () => {
            remoteApi = null
            seq++
            offUpdate?.()
            offReset?.()
            credState = { available: false, views: {} }
            notifyCreds()
          }
        }, 'media-sense credentials')
      })
      function Page() {
        const live = useSyncExternalStore(subscribe, snapshot)
        const cred = useSyncExternalStore(subscribeCreds, credSnapshot)
        const [draft, setDraft] = useState(null),
          [status, setStatus] = useState('')
        const [keyDraft, setKeyDraft] = useState({ ref: '', text: '' }),
          [keyBusy, setKeyBusy] = useState(false),
          [keyMsg, setKeyMsg] = useState(null)
        if (live.status !== 'ready' || !live.value) return h('div', null, t('offline'))
        const base = draft?.base ?? live,
          data = { ...base.value, ...draft?.patch }
        const conflict = base.revision !== live.revision && status !== 'saving'
        const locked = conflict || !live.writable || status === 'saving'
        function change(patch) {
          setStatus('')
          setDraft((prev) => ({ base: prev?.base ?? live, patch: { ...prev?.patch, ...patch } }))
        }
        const numeric = Object.keys(limits)
        const invalid =
          numeric.some((k) => {
            const [lo, hi] = limits[k]
            return (
              data[k] === '' ||
              !(data[k] >= lo && data[k] <= hi) ||
              (k.startsWith('max') && !Number.isInteger(+data[k]))
            )
          }) ||
          (data.provider === 'magpie' &&
            !data.defaultModel.trim() &&
            ['audioModel', 'musicModel', 'videoModel'].some((k) => !data[k].trim()))
        const changes = Object.keys(draft?.patch || {})
          .map((k) => ({
            op: 'set',
            path: [k],
            value: numeric.includes(k)
              ? Number(data[k])
              : typeof data[k] === 'string'
                ? data[k].trim()
                : data[k],
          }))
          .filter((op) => base.value[op.path[0]] !== op.value)
        const save = async () => {
          setStatus('saving')
          try {
            if (await form.mutate(changes, base.revision)) {
              setDraft(null)
              setStatus('saved')
              return
            }
          } catch {}
          setStatus('failed')
        }
        const field = (k, placeholder = '') =>
          h(
            'label',
            { key: k },
            t(k),
            h('input', {
              type: limits[k] ? 'number' : 'text',
              value: data[k] ?? '',
              placeholder,
              disabled: locked,
              min: limits[k]?.[0],
              max: limits[k]?.[1],
              step: k.startsWith('max') ? 1 : 'any',
              onChange: (e) => change({ [k]: e.target.value }),
            }),
          )
        const toggle = (k) =>
          h(
            'label',
            { className: 'ms-switch' },
            h('input', {
              type: 'checkbox',
              checked: !!data[k],
              disabled: locked,
              onChange: (e) => change({ [k]: e.target.checked }),
            }),
            t(k),
          )
        const section = (title, ...body) => h('section', null, h('h3', null, t(title)), ...body)
        const grid = (...items) => h('div', { className: 'ms-grid' }, ...items)
        const hint = {
          magpie: t('required'),
          openai: 'gpt-6.3-astra',
          openrouter: 'openai/gpt-6.3-astra',
          legacy: 'MEDIA_SENSE_MODEL',
        }[data.provider]
        const activeRef = refByProvider[data.provider] || refByProvider.openrouter
        const rawKey = keyDraft.ref === activeRef ? keyDraft.text : ''
        const trimmedKey = rawKey.trim()
        const keyBad = trimmedKey.length > 0 && !legalKey.test(trimmedKey)
        const view = cred.views[activeRef]
        const sourceLabel = !view
          ? t('credChecking')
          : !view.configured
            ? t('credNone')
            : view.source === 'file'
              ? t('credFile')
              : view.source === 'env'
                ? t('credEnv')
                : view.source === 'project-env' || view.source === 'user-env'
                  ? t('credDotenv')
                  : t('credOther')
        const saveKey = async () => {
          const targetRef = activeRef
          const val = trimmedKey
          if (!val || !legalKey.test(val) || !remoteApi?.credentials?.set) return
          setKeyBusy(true)
          setKeyMsg(null)
          try {
            const res = await remoteApi.credentials.set(targetRef, val)
            if (res?.ok === true) {
              setKeyDraft((prev) => (prev.ref === targetRef ? { ref: '', text: '' } : prev))
              await refreshCreds()
              setKeyMsg(t('keySaved'))
            } else {
              setKeyMsg(t('keyFailed'))
            }
          } catch {
            setKeyMsg(t('keyFailed'))
          } finally {
            setKeyBusy(false)
          }
        }
        const unsetKey = async () => {
          const targetRef = activeRef
          if (!remoteApi?.credentials?.unset) return
          setKeyBusy(true)
          setKeyMsg(null)
          try {
            const res = await remoteApi.credentials.unset(targetRef)
            if (res?.ok === true) {
              await refreshCreds()
              setKeyMsg(t('keyRemoved'))
            } else {
              setKeyMsg(t('keyFailed'))
            }
          } catch {
            setKeyMsg(t('keyFailed'))
          } finally {
            setKeyBusy(false)
          }
        }
        const credPanel = !cred.available
          ? h('small', null, t('credentials'), ' · ', h('code', null, keys[data.provider]))
          : h(
              'div',
              { className: 'ms-cred' },
              h(
                'div',
                { className: 'ms-cred-head' },
                h('span', {
                  className: 'ms-dot' + (view ? (view.configured ? ' on' : ' off') : ''),
                  'aria-hidden': true,
                }),
                t('credStore'),
                ' · ',
                h('code', null, activeRef),
                ' · ',
                sourceLabel,
              ),
              view?.writable !== false &&
                h(
                  'div',
                  { className: 'ms-cred-row' },
                  h('input', {
                    type: 'password',
                    autoComplete: 'new-password',
                    spellCheck: false,
                    'aria-label': activeRef,
                    value: rawKey,
                    placeholder:
                      view?.source === 'file'
                        ? view.masked
                          ? view.masked + ' · ' + t('keyReplace')
                          : t('keyReplace')
                        : t('keyPlaceholder'),
                    disabled: keyBusy,
                    onChange: (e) => {
                      setKeyMsg(null)
                      setKeyDraft({ ref: activeRef, text: e.target.value })
                    },
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: keyBusy || !trimmedKey || keyBad,
                      onClick: saveKey,
                    },
                    t('keySave'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: keyBusy || view?.source !== 'file',
                      onClick: unsetKey,
                    },
                    t('keyUnset'),
                  ),
                ),
              keyBad
                ? h('small', { role: 'status' }, t('keyBadChars'))
                : keyMsg
                  ? h('small', { role: 'status' }, keyMsg)
                  : null,
              h('small', null, t('credHint')),
              extraEnv[data.provider]
                ? h('small', null, t('hostEnvExtra'), ' · ', h('code', null, extraEnv[data.provider]))
                : null,
            )
        return h(
          'div',
          { className: 'media-sense' },
          h('style', null, styles),
          section(
            'routing',
            grid(
              h(
                'label',
                null,
                t('provider'),
                h(
                  'select',
                  {
                    disabled: locked,
                    value: data.provider,
                    onChange: (e) =>
                      change({
                        provider: e.target.value,
                        defaultModel: '',
                        musicModel: '',
                        videoModel: '',
                        audioModel: '',
                      }),
                  },
                  ...Object.entries({
                    openrouter: 'OpenRouter',
                    magpie: 'Magpie',
                    openai: 'OpenAI',
                    legacy: t('legacy'),
                  }).map(([value, label]) => h('option', { key: value, value }, label)),
                ),
              ),
              field('defaultModel', hint),
            ),
            credPanel,
            grid(...['musicModel', 'audioModel', 'videoModel'].map((k) => field(k, t('inherit')))),
          ),
          section(
            'access',
            field('mediaRoot'),
            toggle('allowAttachments'),
            h('small', null, t('attachmentHint')),
            toggle('allowRemote'),
            toggle('allowAdaptive'),
          ),
          section(
            'network',
            toggle('allowNetwork'),
            toggle('proactiveNetwork'),
            field('mediaHosts'),
            grid(field('maxDownloadMiB'), field('maxCacheMiB'), field('maxCacheMinutes')),
            h('small', null, t('netHint')),
          ),
          section(
            'isolation',
            toggle('skipSubagents'),
            field('excludePresets', 'reflection, evolution'),
            h('small', null, t('presetHint')),
          ),
          section(
            'proactive',
            h('small', null, t('proactiveHint')),
            grid(
              ...['proactiveProbe', 'proactiveMusic', 'proactiveAudio', 'proactiveVideo'].map((k) =>
                h('div', { key: k }, toggle(k)),
              ),
            ),
          ),
          section(
            'budget',
            grid(...numeric.slice(0, 3).map((k) => field(k)), field('mediaUSD')),
            grid(...numeric.slice(3, 5).map((k) => field(k))),
            h('small', null, t('usage')),
          ),
          section(
            'limits',
            grid(...numeric.slice(5, 10).map((k) => field(k))),
            h('small', null, t('check')),
            h('code', null, '/media test audio · /media test mixed · /media test adaptive'),
          ),
          h(
            'footer',
            null,
            h(
              'span',
              { role: 'status' },
              conflict
                ? t('conflict')
                : invalid
                  ? t('invalid')
                  : status && status !== 'saving'
                    ? t(status)
                    : '',
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: !draft || status === 'saving',
                onClick: () => {
                  setDraft(null)
                  setStatus('')
                },
              },
              t('cancel'),
            ),
            h(
              'button',
              {
                className: 'ms-save',
                type: 'button',
                disabled: locked || invalid || !changes.length,
                onClick: save,
              },
              t('save'),
            ),
          ),
        )
      }
      const nav = { id, order: 19, locale: ns, label: () => t('title') }
      function mount(slot, descriptor, component) {
        ctx.effect(
          () =>
            ctx.configForms.whileServed(['media-sense'], () =>
              ctx.slots.inject(slot, () =>
                ctx.slots.register({ name: slot, ...descriptor }, component),
              ),
            ),
          'media-sense ' + slot,
        )
      }
      mount('plugins.bundle.config', { key: id, locale: ns }, Page)
      mount('settings.section', nav, Page)
      mount('settings.section.icon', nav, () => h('span', { 'aria-hidden': true }, '♫'))
    }
    return { inject: ['slots', 'locale', 'configForms'], apply }
  },
})
