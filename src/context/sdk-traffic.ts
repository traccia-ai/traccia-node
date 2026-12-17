/**
 * Marks HTTP traffic the SDK sends itself: policy checks and settles, block records, agent
 * status reads, prompt and eval runtime calls, and OTLP export.
 *
 * The outbound HTTP checks (governance/outbound-http) skip a request only while this mark is
 * set, not by hostname, so an agent's own calls to the Traccia host (another port, another
 * path) are still checked. It also keeps a policy check from checking itself.
 */

import { AsyncLocalStorage } from 'async_hooks';

const STORAGE_KEY = Symbol.for('traccia.sdkTraffic');

function storage(): AsyncLocalStorage<boolean> {
  const host = globalThis as typeof globalThis & { [STORAGE_KEY]?: AsyncLocalStorage<boolean> };
  if (!host[STORAGE_KEY]) host[STORAGE_KEY] = new AsyncLocalStorage<boolean>();
  return host[STORAGE_KEY];
}

/** Run work (an SDK request) as SDK traffic: outbound HTTP checks skip what it sends. */
export function asSdkTraffic<T>(work: () => T): T {
  return storage().run(true, work);
}

/** True while the SDK sends its own request. */
export function isSdkTraffic(): boolean {
  return storage().getStore() === true;
}
