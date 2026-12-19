import { contextOf, isUserInput } from './source.js'

const permissions = {
  media_probe: 'proactiveProbe',
  music_listen: 'proactiveMusic',
  audio_listen: 'proactiveAudio',
  video_watch: 'proactiveVideo',
}

export function excluded(ctx, cfg, agent) {
  const session = agent?.session
  const header = session?.header
  if (cfg.skipSubagents && (header?.origin === 'subagent' || header?.delegationDepth > 0))
    return true
  const denied = cfg.excludePresets.split(/[,，\s]+/).filter(Boolean)
  if (!denied.length) return false
  if (!session) return true
  try {
    // The immutable header only records the preset at creation.
    const registry = ctx?.get?.('agentPresets')
    const id =
      registry?.presetForSession?.(session) ??
      (agent.ctx && registry?.composedPreset?.(agent.ctx)) ??
      header?.agentPreset
    return typeof id !== 'string' || !id.trim() || denied.includes(id)
  } catch {
    // A failed projection read must not re-authorize the original preset.
    return true
  }
}

export function allowed(cfg, tool, origin) {
  return (
    (tool === 'media_probe' || cfg.allowRemote) &&
    (origin === 'shared' || cfg[permissions[tool]] === true)
  )
}

// DSH 0.2 claims inbox items before resolving tools. Until step/start, keep
// only the turn boundary, never files or text. A pre-step hook may still
// reject or rewrite input, so execution always checks committed events.
function trackUserClaims(ctx) {
  const pending = new WeakMap()
  ctx.on?.(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      if (!isUserInput(message)) return
      const { openTurnStartSeq, lastTurn } = ctx.agents.turnBoundaryOf(agent.session)
      if (lastTurn === turn && Number.isSafeInteger(openTurnStartSeq) && openTurnStartSeq >= 0)
        pending.set(agent.session, openTurnStartSeq)
    },
    { global: true },
  )
  ctx.on?.(
    'session/event',
    (session, event) => {
      if (event.type === 'step/start' || event.type === 'turn/end') pending.delete(session)
    },
    { global: true },
  )
  ctx.on?.(
    'session/disposed',
    (session) => {
      pending.delete(session)
    },
    { global: true },
  )
  return pending
}

// 0.2 has registration-time activation predicates. 0.3 uses scoped masks.
// A second check in execute is mandatory even for tools resolved in a prior step.
export function installTools(ctx, current, definitions) {
  const active = new Map(),
    masks = new Map()
  const legacy = typeof ctx.tools.resolve === 'function'
  const pending = legacy ? trackUserClaims(ctx) : null
  function mask(agent) {
    if (legacy || !agent?.ctx?.tools?.restrict) return
    if (excluded(ctx, current(), agent)) {
      if (!masks.has(agent))
        masks.set(agent, agent.ctx.tools.restrict({ deny: definitions.map((t) => t.name) }))
    } else release(agent)
  }
  function release(agent) {
    const dispose = masks.get(agent)
    masks.delete(agent)
    dispose?.()
  }
  function sync() {
    const cfg = current()
    for (const def of definitions) {
      const name = def.name
      if (name !== 'media_probe' && !cfg.allowRemote) {
        if (active.has(name)) {
          active.get(name)?.()
          active.delete(name)
        }
        continue
      }
      if (active.has(name)) continue
      const when = async ({ agent, signal }) => {
        signal?.throwIfAborted()
        const options = current()
        if (excluded(ctx, options, agent)) return false
        const turn = ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq
        if (turn != null && pending?.get(agent.session) === turn)
          return allowed(options, name, 'shared')
        const context = await contextOf(agent.session, turn, signal)
        signal?.throwIfAborted()
        return allowed(options, name, context.origin)
      }
      active.set(name, legacy ? ctx.tools.register(def, { when }) : ctx.tools.register(def))
    }
    if (!legacy) for (const agent of ctx.agents.list?.() ?? []) mask(agent)
  }
  sync()
  if (!legacy) {
    ctx.on?.('agent/created', ({ agent }) => mask(agent), { global: true })
    ctx.on?.('agent-preset/selected', (id) => mask(ctx.agents.get(id)), { global: true })
    ctx.on?.('agent/disposed', ({ agent }) => release(agent), { global: true })
    ctx.effect(() => () => {
      for (const agent of masks.keys()) release(agent)
    })
  }
  return sync
}
