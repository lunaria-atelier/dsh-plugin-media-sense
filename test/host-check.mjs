// Run with a directory containing the specific DSH install's node_modules.
// No API keys, user profile or network required.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { apply, Config } from '../index.js'
import { contextOf } from '../lib/source.js'
const fromHost = createRequire(resolve(process.argv[2] || '.', 'package.json'))
const load = (name) => import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-' + name)))
const { assertSupportedJsonSchema } = await load('tools')
const { Session } = await load('session')
const user = {
  id: 'fixture',
  role: 'user',
  source: { kind: 'user', rpcId: 'discord-fixture' },
  content: [
    {
      type: 'text',
      text: '<dsh_im_files>\n{"files":[{"path":".dsh-im/inbound/20261219-123400-abcdef/01-test.ogg"}]}\n</dsh_im_files>',
    },
  ],
}
let session
if (Session?.create) {
  session = Session.create('fixture')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', user, { surfaceOp: 'append' })
} else {
  // 0.3 only exports the session interface. Supply the documented async view.
  session = { readEvents: async () => [{ type: 'user/message', data: user }] }
}
const context = await contextOf(session, 0)
assert.equal(context.origin, 'shared')
assert.equal(context.files.length, 1)
let validated = 0
apply(
  {
    agents: {},
    tools: {
      register(def) {
        assertSupportedJsonSchema(def.parameters)
        assertSupportedJsonSchema(def.output.schema)
        validated++
      },
    },
    effect: (f) => f(),
  },
  Config({ allowRemote: true }),
)
assert.equal(validated, 4)
console.log(
  'DSH tool schemas OK; Discord turn OK:',
  Session?.create ? 'native Session' : 'async fixture',
)
