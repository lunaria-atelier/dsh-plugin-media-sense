import test from 'node:test'
import assert from 'node:assert/strict'
import { route } from '../lib/route.js'

const config = (provider) => ({
  provider,
  defaultModel: '',
  musicModel: '',
  audioModel: '',
  videoModel: '',
})

test('Gemini route resolves model action and API key', () => {
  const remote = route(config('gemini'), 'audio_listen', {
    MEDIA_SENSE_GEMINI_KEY: 'test-key',
  })
  assert.equal(remote.provider, 'gemini')
  assert.equal(remote.protocol, 'gemini')
  assert.equal(remote.model, 'gemini-2.5-flash')
  assert.match(remote.endpoint, /gemini-2\.5-flash:generateContent$/)
})

test('Qwen route uses OpenAI Chat compatibility', () => {
  const remote = route(config('qwen'), 'music_listen', {
    MEDIA_SENSE_QWEN_KEY: 'test-key',
  })
  assert.equal(remote.provider, 'qwen')
  assert.equal(remote.protocol, 'openai-chat')
  assert.equal(remote.model, 'qwen-omni-turbo')
  assert.match(remote.endpoint, /chat\/completions$/)
})

test('Gemini endpoint template can be overridden without query credentials', () => {
  const remote = route(config('gemini'), 'audio_listen', {
    MEDIA_SENSE_GEMINI_KEY: 'test-key',
    MEDIA_SENSE_GEMINI_ENDPOINT:
      'https://example.test/v1/models/{model}:generateContent',
  })
  assert.equal(remote.endpoint, 'https://example.test/v1/models/gemini-2.5-flash:generateContent')
})
