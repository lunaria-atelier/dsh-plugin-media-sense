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
  const key = env[keyName]?.trim()
  if (!key) throw Error('请给 DSH 服务设置 ' + keyName + '。')
  return { endpoint: url.href, key, model: selected }
}
