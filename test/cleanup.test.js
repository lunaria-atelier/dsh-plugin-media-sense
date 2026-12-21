import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reapStaleTempDirs } from '../lib/cleanup.js'

test('startup cleanup only removes old plugin-owned directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'media-sense-cleanup-test-'))
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  try {
    const staleDownload = join(root, 'media-sense-old')
    const staleCache = join(root, 'media-sense-cache-old')
    const freshDownload = join(root, 'media-sense-fresh')
    const dshIm = join(root, '.dsh-im-inbound-old')
    const ordinary = join(root, 'unrelated-old')
    await Promise.all([
      writeFile(join(await mkdtemp(staleDownload), 'clip'), 'x'),
      mkdtemp(staleCache),
      mkdtemp(freshDownload),
      mkdtemp(dshIm),
      mkdtemp(ordinary),
    ])
    // mkdtemp appends a random suffix, so resolve the actual entries by name.
    const entries = await readdir(root)
    for (const name of entries.filter((name) => !name.includes('fresh'))) {
      await utimes(join(root, name), old, old)
    }
    const removed = await reapStaleTempDirs(Date.now(), root)
    assert.equal(removed, 2)
    const remaining = await readdir(root)
    assert.equal(remaining.some((name) => name.includes('fresh')), true)
    assert.equal(remaining.some((name) => name.startsWith('.dsh-im')), true)
    assert.equal(remaining.some((name) => name.startsWith('unrelated')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('startup cleanup does not follow symlinks or remove fresh directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'media-sense-cleanup-test-'))
  const target = await mkdtemp(join(root, 'target-'))
  try {
    await symlink(target, join(root, 'media-sense-link'))
    await mkdtemp(join(root, 'media-sense-cache-fresh'))
    const removed = await reapStaleTempDirs(Date.now(), root, 0)
    assert.equal(removed, 1)
    await access(join(root, 'media-sense-link'))
    await access(target)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(target, { recursive: true, force: true })
  }
})
