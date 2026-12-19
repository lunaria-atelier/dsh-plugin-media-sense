import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const rounded = (n) => Math.round(n * 1e8) / 1e8
const day = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
function openLedger() {
  const dir =
    process.env.MEDIA_SENSE_STATE_DIR ||
    path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'media-sense')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(dir, 'usage.sqlite'), { timeout: 3000 })
  db.exec(
    'CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, day TEXT, origin TEXT, provider TEXT, model TEXT, usd REAL, basis TEXT, at INTEGER)',
  )
  return db
}
function run(fn) {
  let db
  try {
    db = openLedger()
    return fn(db)
  } catch (e) {
    if (e instanceof Limit) throw e
    throw Error('无法读写媒体用量账本，请检查状态目录。')
  } finally {
    db?.close()
  }
}
class Limit extends Error {}
export function daily(date = day()) {
  return run((db) => ({
    date,
    rows: db
      .prepare(
        'SELECT origin,provider,model,basis,count(*) requests,round(sum(usd),8) usd FROM usage WHERE day=? GROUP BY origin,provider,model,basis',
      )
      .all(date),
    totalUSD: rounded(
      db.prepare('SELECT coalesce(sum(usd),0) total FROM usage WHERE day=?').get(date).total,
    ),
  }))
}

export function meter(cfg, origin, model, item) {
  let spent = 0
  const cap = origin === 'auto' ? cfg.autoUSD : cfg.sharedUSD
  const price = (i, o) => (i * cfg.inputRate + o * cfg.outputRate) / 1e6
  return {
    before({ coverage, plan, round, hasAudio }) {
      const secs = hasAudio
        ? plan.adaptive
          ? coverage.audio.reduce((n, [a, b]) => n + b - a, 0)
          : plan.seconds
        : 0
      const expected = rounded(
        price(
          500 +
            plan.focus.length +
            Math.ceil(secs * 20) +
            coverage.frames.length * 512 +
            round * cfg.maxOutput,
          cfg.maxOutput,
        ),
      )
      if (spent + expected > cap + 1e-9)
        throw new Limit('超过单次媒体软预算，建议缩短选段或减少帧数。')
      if (item && item.spent + expected > cfg.mediaUSD + 1e-9)
        throw new Limit('已达到单份媒体累计软预算。')
      const id = run((db) => {
        db.exec('BEGIN IMMEDIATE')
        const date = day()
        const used = db
          .prepare('SELECT coalesce(sum(usd),0) total FROM usage WHERE day=?')
          .get(date).total
        if (used + expected > cfg.dailyUSD + 1e-9) throw new Limit('今日媒体软预算不足。')
        const entry = db
          .prepare(
            "INSERT INTO usage(day,origin,provider,model,usd,basis,at) VALUES(?,?,?,?,?,'pending',?)",
          )
          .run(date, origin, cfg.provider, model, expected, Date.now())
        db.exec('COMMIT')
        return entry.lastInsertRowid
      })
      if (item) item.spent += expected
      // If transport fails or the host stops mid-request, leave the reservation
      // visible as unconfirmed. Never assume an absent receipt means a free call.
      return (usage = {}) => {
        let usd = expected,
          basis = 'pending'
        const valid = (x) => Number.isFinite(x) && x >= 0
        if (valid(usage?.cost)) {
          usd = usage.cost
          basis = 'reported'
        } else if (valid(usage?.input_tokens) && valid(usage?.output_tokens)) {
          usd = price(usage.input_tokens, usage.output_tokens)
          basis = 'estimated'
        }
        run((db) => db.prepare('UPDATE usage SET usd=?,basis=? WHERE id=?').run(usd, basis, id))
        if (item) item.spent += usd - expected
        spent += usd
        return { usd: rounded(usd), basis }
      }
    },
  }
}
