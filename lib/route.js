const presets = {
  openrouter: [
    'https://openrouter.ai/api/v1/responses',
    'openai/gpt-6.3-astra',
    'MEDIA_SENSE_OPENROUTER_KEY',
  ],
  openai: ['https://api.openai.com/v1/responses', 'gpt-6.3-astra', 'MEDIA_SENSE_OPENAI_KEY'],
  magpie: ['', '', 'MEDIA_SENSE_MAGPIE_KEY'],
  legacy: ['https://api.openai.com/v1/responses', 'gpt-6.3-astra', 'MEDIA_SENSE_API_KEY'],
}
const legalKey = /^[\x21-\x7E]+$/
const safeSource = (s) => (typeof s === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(s) ? s : 'managed')
const missingKey = (keyName) =>
  Error('未配置 ' + keyName + '。请在视听感知设置页保存密钥，或给 DSH 服务设置该环境变量。')

export function keyRefOf(provider) {
  if (!Object.hasOwn(presets, provider)) throw Error('未知提供商。')
  return presets[provider][2]
}

export function route(cfg, tool, env = process.env) {
  const p = cfg.provider
  if (!Object.hasOwn(presets, p)) throw Error('未知提供商。')
  const [standard, model, keyName] = presets[p]
  const endpoint =
    p === 'magpie'
      ? env.MEDIA_SENSE_MAGPIE_ENDPOINT
      : p === 'legacy'
        ? env.MEDIA_SENSE_ENDPOINT || standard
        : standard
  const url = URL.parse(endpoint || '')
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname)
  const local = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url?.hostname)
  const permittedHttp = loopback || (p === 'magpie' && local && env.MEDIA_SENSE_ALLOW_LAN_HTTP === '1')
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && permittedHttp))
  )
    throw Error('请检查完整 Responses 端点。内网 HTTP 仅限显式授权的 Magpie 私网 IP。')
  const field = { music_listen: 'musicModel', audio_listen: 'audioModel', video_watch: 'videoModel' }[
    tool
  ]
  const selected =
    cfg[field].trim() ||
    cfg.defaultModel.trim() ||
    (p === 'legacy' ? env.MEDIA_SENSE_MODEL : '') ||
    model
  if (!selected) throw Error('请填写网关中实际可用的模型 ID。')
  return { endpoint: url.href, model: selected, keyName }
}

export async function resolveKey(credentials, keyName, env = process.env) {
  if (credentials != null) {
    let hit
    try {
      hit = await credentials.resolve(keyName)
    } catch {
      throw Error('无法读取 DSH 凭据服务中的 ' + keyName + '，请检查本地凭据存储状态与权限。')
    }
    if (!hit || typeof hit.value !== 'string') throw missingKey(keyName)
    const source = safeSource(hit.source)
    const key = hit.value.trim()
    if (!key)
      throw Error(keyName + ' 当前为空白（来源：' + source + '），请在设置页重新保存或移除托管值。')
    if (!legalKey.test(key))
      throw Error(
        keyName + ' 含空白或非法请求头字符（来源：' + source + '），请只保存原始密钥（勿含 Bearer 前缀）。',
      )
    return { key, source }
  }
  const raw = env?.[keyName]
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key) throw missingKey(keyName)
  if (!legalKey.test(key))
    throw Error(
      keyName + ' 含空白或非法请求头字符（来源：env），请只保存原始密钥（勿含 Bearer 前缀）。',
    )
  return { key, source: 'env' }
}

export async function describeKey(credentials, keyName, env = process.env) {
  if (credentials != null) {
    let info
    try {
      info = await credentials.describe(keyName)
    } catch {
      throw Error('无法查询 DSH 凭据服务中的 ' + keyName + '，请检查本地凭据存储状态与权限。')
    }
    const configured = Boolean(info?.configured)
    return {
      ref: keyName,
      configured,
      source: configured ? safeSource(info?.source) : 'none',
      writable: Boolean(info?.writable),
    }
  }
  const configured = Boolean(typeof env?.[keyName] === 'string' && env[keyName].trim())
  return { ref: keyName, configured, source: configured ? 'env' : 'none', writable: false }
}
