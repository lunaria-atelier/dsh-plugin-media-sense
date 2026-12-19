// The first caller owns the temporary media file until the shared job settles.
// Cancelling one waiter must not tear down another waiter's decoder.
export async function share(flights, key, signal, start) {
  signal.throwIfAborted()
  let entry = flights.get(key)
  const owner = !entry
  if (owner) {
    const controller = new AbortController()
    entry = { controller, waiters: 0 }
    entry.promise = Promise.resolve()
      .then(() => start(controller.signal))
      .finally(() => {
        if (flights.get(key) === entry) flights.delete(key)
      })
    flights.set(key, entry)
  }
  entry.waiters++
  let active = true
  function detach() {
    if (!active) return
    active = false
    if (--entry.waiters === 0) {
      entry.controller.abort()
      if (flights.get(key) === entry) flights.delete(key)
    }
  }
  signal.addEventListener('abort', detach, { once: true })
  try {
    const result = await entry.promise
    signal.throwIfAborted()
    if (owner) return result
    return {
      ...structuredClone(result),
      coalesced: true,
      usage: { requests: 0, input_tokens: 0, output_tokens: 0, missing: false, charges: [] },
    }
  } finally {
    signal.removeEventListener('abort', detach)
    detach()
  }
}
