/**
 * Client-side prompt cache with TTL and stale-while-revalidate.
 */

export type CacheKey = [string, string];

export interface CacheEntry {
  payload: Record<string, unknown>;
  fetchedAt: number;
  etag?: string;
}

export class PromptCache {
  private entries = new Map<string, CacheEntry>();
  /** The current background refresh per key; a refresh whose token is gone must not store its result. */
  private refreshing = new Map<string, symbol>();

  constructor(public ttlSeconds = 60) {}

  clear(): void {
    this.entries.clear();
    this.refreshing.clear();
  }

  private serialize(key: CacheKey): string {
    return `${key[0]}|${key[1]}`;
  }

  makeKey(name: string, opts: { label?: string | null; version?: number | null }): CacheKey {
    if (opts.version != null) {
      return [name, `version:${opts.version}`];
    }
    return [name, `label:${opts.label || 'production'}`];
  }

  get(key: CacheKey): { entry: CacheEntry; isFresh: boolean } | undefined {
    const entry = this.entries.get(this.serialize(key));
    if (!entry) return undefined;
    const age = (Date.now() - entry.fetchedAt) / 1000;
    return { entry, isFresh: age < this.ttlSeconds };
  }

  set(key: CacheKey, payload: Record<string, unknown>, etag?: string): void {
    const id = this.serialize(key);
    this.entries.set(id, {
      payload,
      fetchedAt: Date.now(),
      etag,
    });
    // This write supersedes any background refresh still in flight.
    this.refreshing.delete(id);
  }

  /** Returns a token for the new refresh, or undefined if one is already running for this key. */
  private beginRefresh(key: CacheKey): symbol | undefined {
    const id = this.serialize(key);
    if (this.refreshing.has(id)) return undefined;
    const token = Symbol(id);
    this.refreshing.set(id, token);
    return token;
  }

  private isCurrentRefresh(key: CacheKey, token: symbol): boolean {
    return this.refreshing.get(this.serialize(key)) === token;
  }

  private endRefresh(key: CacheKey, token: symbol): void {
    if (this.isCurrentRefresh(key, token)) this.refreshing.delete(this.serialize(key));
  }

  staleWhileRevalidate(
    key: CacheKey,
    fetch: () => Promise<{ payload: Record<string, unknown>; etag?: string }>,
  ): void {
    const token = this.beginRefresh(key);
    if (!token) return;
    void (async () => {
      try {
        const { payload, etag } = await fetch();
        // clear() or a newer set() invalidates this refresh.
        if (this.isCurrentRefresh(key, token)) this.set(key, payload, etag);
      } catch (err) {
        console.warn(`[traccia.prompts] prompt_stale_served: background refresh failed for ${key.join(',')}:`, err);
      } finally {
        this.endRefresh(key, token);
      }
    })();
  }
}
