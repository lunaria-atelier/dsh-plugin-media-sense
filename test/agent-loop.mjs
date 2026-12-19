// Run from a checkout. The host argument is an isolated npm prefix containing @deepseek-ai/dsh.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const bin = resolve(process.argv[2] || '.', 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const llm = createRequire(bin).resolve('@deepseek-ai/dsh-llm')
const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-sense-host-')))
const probe = !process.argv.includes('--no-proactive-probe')
const patch = join(dir, 'test.yml')
const config = {
  mediaRoot: dir,
  allowAttachments: true,
  allowRemote: true,
  proactiveProbe: probe,
  provider: 'magpie',
  defaultModel: 'offline',
  excludePresets: 'blocked',
}
try {
  await mkdir(join(dir, '.dsh-im/inbound/20261219-010203-abcdef'), { recursive: true })
  execFileSync('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    join(dir, 'tone.wav'),
  ])
  await writeFile(
    patch,
    JSON.stringify([
      {
        insert: [
          { id: 'media-sense', name: resolve(import.meta.dirname, '../index.js'), config },
          { id: 'offline-check', name: join(import.meta.dirname, 'offline-host.mjs') },
        ],
      },
    ]),
  )
  const child = spawn(
    process.execPath,
    [bin, 'web', '--patch', patch, '--no-open', '--port', '0'],
    {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        DSH_HOME: dir,
        TEST_LLM: pathToFileURL(llm).href,
        TEST_PROBE: String(probe),
        MEDIA_SENSE_MAGPIE_KEY: 'local-test',
      },
    },
  )
  let output = '',
    ready = false
  const capture = (chunk) => {
    output += chunk
    if (!ready && output.includes('dsh web: http')) {
      ready = true
      writeFile(join(dir, 'ready'), '').catch(() => child.kill())
    }
    if (/MEDIA-HOST-(OK|FAIL)\n/.test(output)) child.kill()
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  try {
    await once(child, 'close')
  } finally {
    clearTimeout(timer)
  }
  if (!output.includes('MEDIA-HOST-OK\n'))
    throw Error(output.replace(/^.*token=.*$/gm, '').slice(-2500))
  console.log(
    output
      .split('\n')
      .filter((s) => s.startsWith('PASS '))
      .join('\n'),
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}
