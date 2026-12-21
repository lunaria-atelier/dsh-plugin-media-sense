const presets = {
  openrouter: [
    'https://openrouter.ai/api/v1/responses',
    'openai/gpt-6.3-astra',
    'MEDIA_SENSE_OPENROUTER_KEY',
    'responses',
  ],
  openai: ['https://api.openai.com/v1/responses', 'gpt-6.3-astra', 'MEDIA_SENSE_OPENAI_KEY', 'responses'],
  magpie: ['', '', 'MEDIA_SENSE_MAGPIE_KEY', 'responses'],
  legacy: ['https://api.openai.com/v1/responses', 'gpt-6.3-astra', 'MEDIA_SENSE_API_KEY', 'responses'],
  gemini: [
    'https://generativelanguage.googleapis.com/v1beta/models',
    'gemini-2.5-flash',
    'MEDIA_SENSE_GEMINI_KEY',
    'gemini',
  ],
  qwen: [
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    'qwen-omni-turbo',
    'MEDIA_SENSE_QWEN_KEY',
    'openai-chat',
  ],
}

function endpointFor(provider, endpoint, model) {
  if (provider !== 'gemini') return endpoint
  if (endpoint.includes('{model}')) return endpoint.replaceAll('{model}', encodeURIComponent(model))
  if (endpoint.endsWith(':generateContent')) return endpoint
  return endpoint.replace(/\/$/, '') + '/' + encodeURIComponent(model) + ':generateContent'
}

export function route(cfg, tool, env = process.env) {
  const p = cfg.provider
  if (!Object.hasOwn(presets, p)) throw Error('未知提供商。')
  const [standard, model, keyName, protocol] = presets[p]
  const configuredEndpoint =
    p === 'magpie'
      ? env.MEDIA_SENSE_MAGPIE_ENDPOINT
      : p === 'legacy'
        ? env.MEDIA_SENSE_ENDPOINT || standard
        : p === 'gemini'
          ? env.MEDIA_SENSE_GEMINI_ENDPOINT || standard
          : p === 'qwen'
            ? env.MEDIA_SENSE_QWEN_ENDPOINT || standard
            : standard
  const field = {
    music_listen: 'musicModel',
    audio_listen: 'audioModel',
    video_watch: 'videoModel',
  }[tool]
  const selected =
    cfg[field]?.trim() ||
    cfg.defaultModel.trim() ||
    (p === 'legacy' ? env.MEDIA_SENSE_MODEL : '') ||
    model
  if (!selected) throw Error('请填写网关中实际可用的模型 ID。')
  const endpoint = endpointFor(p, configuredEndpoint, selected)
  const url = URL.parse(endpoint || '')
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname)
  const local = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url?.hostname)
  const permittedHttp =
    loopback || (p === 'magpie' && local && env.MEDIA_SENSE_ALLOW_LAN_HTTP === '1')
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && permittedHttp))
  )
    throw Error('请检查完整端点。内网 HTTP 仅限显式授权的 Magpie 私网 IP。')
  const key = env[keyName]?.trim()
  if (!key) throw Error('请给 DSH 服务设置 ' + keyName + '。')
  return { endpoint: url.href, key, model: selected, provider: p, protocol }
}
