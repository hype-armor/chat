// Load the actual production worker after disabling service transport.
export {}
const localFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href)
  if (url.origin !== location.origin || url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
    throw new Error('Service transport is disabled in the storage ownership fixture')
  }
  return localFetch(input, init)
}
globalThis.WebSocket = new Proxy(globalThis.WebSocket, { construct() { throw new Error('No service sockets in the storage ownership fixture') } })
await import('../core/worker')
self.postMessage({ fixtureReady: true })
