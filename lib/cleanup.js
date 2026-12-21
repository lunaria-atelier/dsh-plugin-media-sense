import { lstat, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// These are the only directories this plugin creates in the system temp root.
// dsh-im files and mediaRoot are deliberately outside this cleanup boundary.
export const ownedTempPrefixes = ['media-sense-', 'media-sense-cache-']
export const staleTempGraceMs = 24 * 60 * 60 * 1000

const isOwnedTempName = (entry) =>
  ownedTempPrefixes.some((prefix) => entry.name.startsWith(prefix))

/**
 * Remove plugin-owned directories left behind by an interrupted process.
 *
 * The age grace prevents a second DSH process from deleting a directory that
 * is still in use. Only directory entries with our exact prefixes are
 * considered, and failures are intentionally ignored so startup remains
 * available even when another process has a directory open.
 */
export async function reapStaleTempDirs(
  now = Date.now(),
  root = tmpdir(),
  maxAgeMs = staleTempGraceMs,
) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!isOwnedTempName(entry)) continue
    const target = path.join(root, entry.name)
    const info = await lstat(target).catch(() => null)
    // lstat keeps a symlink or a regular file outside the recursive removal
    // boundary, even if it races with the directory scan.
    if (!info?.isDirectory() || now - info.mtimeMs < maxAgeMs) continue
    try {
      await rm(target, { recursive: true, force: true })
      removed++
    } catch {}
  }
  return removed
}
