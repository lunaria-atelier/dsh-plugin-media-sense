import { contextOf } from './source.js'

const permissions = {
  media_probe: 'proactiveProbe',
  music_listen: 'proactiveMusic',
  audio_listen: 'proactiveAudio',
  video_watch: 'proactiveVideo',
}

export function excluded(cfg, session) {
  const header = session?.header
  if (cfg.skipSubagents && (header?.origin === 'subagent' || header?.delegationDepth > 0)) return true
  const denied = cfg.excludePresets.split(/[,，\s]+/).filter(Boolean)
  return denied.length > 0 && (!header?.agentPreset || denied.includes(header.agentPreset))
}

export function allowed(cfg, tool, origin) {
  return (
    (tool === 'media_probe' || cfg.allowRemote) &&
    (origin === 'shared' || cfg[permissions[tool]] === true)
  )
}

// 0.2 has registration-time activation predicates. 0.3 uses scoped masks.
// A second check in execute is mandatory even for tools resolved in a prior step.
export function installTools(ctx, current, definitions) {
  const active = new Map(),
    masks = new Map()
  const legacy = typeof ctx.tools.resolve === 'function'
  function mask(agent) {
    if (legacy || !agent?.ctx?.tools?.restrict) return
    if (excluded(current(), agent.session)) {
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
        if (excluded(options, agent.session)) return false
        const turn = ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq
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
    ctx.on?.('agent/disposed', ({ agent }) => release(agent), { global: true })
    ctx.effect(() => () => {
      for (const agent of masks.keys()) release(agent)
    })
  }
  return sync
}
