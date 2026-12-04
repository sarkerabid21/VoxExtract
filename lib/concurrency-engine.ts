export interface ConcurrencyMetrics {
  maxConcurrentWorkers: number;
  activeWorkers: number;
  queuedJobs: number;
  inFlightCoalescedKeys: number;
  totalProcessed: number;
  cacheHits: number;
  coalescedHits: number;
  cacheSize: number;
  maxCacheEntries: number;
  avgProcessingMs: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

/**
 * Thread-safe O(1) LRU Cache with TTL expiration.
 * Designed so 30–200+ concurrent users querying popular videos receive instant <2ms responses.
 */
export class LRUCache<K, V> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly store = new Map<K, CacheEntry<V>>();

  constructor(maxEntries = 250, ttlMs = 1000 * 60 * 30) {
    this.maxEntries = Math.max(1, maxEntries);
    this.ttlMs = Math.max(100, ttlMs);
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }

    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.store.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  clear(): void {
    this.store.clear();
  }
}

/**
 * High-Concurrency Extraction Coordinator (30 to 200+ simultaneous users).
 * Combines:
 * 1. LRU Cache (sub-millisecond reads for previously extracted videos)
 * 2. Singleflight Request Coalescing (if 100 users request the same video simultaneously, only 1 job executes)
 * 3. Bounded Semaphore Worker Pool (prevents memory/CPU saturation and event-loop stalls under heavy burst load)
 */
export class HighConcurrencyExtractionPool<T> {
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly cache: LRUCache<string, T>;
  private readonly inFlight = new Map<string, Promise<{ data: T; cached: boolean; coalesced: boolean }>>();
  private readonly waitQueue: Array<() => void> = [];

  private activeWorkers = 0;
  private totalProcessed = 0;
  private cacheHits = 0;
  private coalescedHits = 0;
  private totalProcessingTimeMs = 0;

  constructor(options?: {
    maxConcurrency?: number;
    maxQueueSize?: number;
    cacheSize?: number;
    cacheTtlMs?: number;
  }) {
    this.maxConcurrency = options?.maxConcurrency ?? 32;
    this.maxQueueSize = options?.maxQueueSize ?? 500;
    this.cache = new LRUCache<string, T>(
      options?.cacheSize ?? 300,
      options?.cacheTtlMs ?? 1000 * 60 * 60
    );
  }

  async execute(
    canonicalKey: string,
    task: () => Promise<T>,
    options?: { bypassCache?: boolean }
  ): Promise<{ data: T; cached: boolean; coalesced: boolean }> {
    // 1. Fast path: check LRU Cache
    if (!options?.bypassCache) {
      const cachedVal = this.cache.get(canonicalKey);
      if (cachedVal !== undefined) {
        this.cacheHits += 1;
        this.totalProcessed += 1;
        return { data: cachedVal, cached: true, coalesced: false };
      }
    }

    // 2. Singleflight path: if another user is currently extracting the exact same video, share the promise
    const existingFlight = this.inFlight.get(canonicalKey);
    if (existingFlight && !options?.bypassCache) {
      this.coalescedHits += 1;
      this.totalProcessed += 1;
      const resolved = await existingFlight;
      return { data: resolved.data, cached: false, coalesced: true };
    }

    // 3. Backpressure protection if queue is beyond capacity
    if (this.waitQueue.length >= this.maxQueueSize) {
      throw new Error(
        `Server extraction queue is at capacity (${this.maxQueueSize} waiting jobs). Please retry in a few seconds.`
      );
    }

    const flightPromise = this.runWithSemaphore(canonicalKey, task);
    this.inFlight.set(canonicalKey, flightPromise);

    try {
      return await flightPromise;
    } finally {
      this.inFlight.delete(canonicalKey);
    }
  }

  private async runWithSemaphore(
    canonicalKey: string,
    task: () => Promise<T>
  ): Promise<{ data: T; cached: boolean; coalesced: boolean }> {
    if (this.activeWorkers >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }

    this.activeWorkers += 1;
    const startMs = Date.now();

    try {
      const result = await task();
      const elapsed = Math.max(1, Date.now() - startMs);
      this.totalProcessingTimeMs += elapsed;
      this.totalProcessed += 1;
      this.cache.set(canonicalKey, result);
      return { data: result, cached: false, coalesced: false };
    } finally {
      this.activeWorkers -= 1;
      const next = this.waitQueue.shift();
      if (next) {
        next();
      }
    }
  }

  getMetrics(): ConcurrencyMetrics {
    const completedWorkers = Math.max(1, this.totalProcessed - this.cacheHits - this.coalescedHits);
    return {
      maxConcurrentWorkers: this.maxConcurrency,
      activeWorkers: this.activeWorkers,
      queuedJobs: this.waitQueue.length,
      inFlightCoalescedKeys: this.inFlight.size,
      totalProcessed: this.totalProcessed,
      cacheHits: this.cacheHits,
      coalescedHits: this.coalescedHits,
      cacheSize: this.cache.size,
      maxCacheEntries: this.cache.capacity,
      avgProcessingMs:
        this.totalProcessingTimeMs > 0
          ? Math.round(this.totalProcessingTimeMs / completedWorkers)
          : 0,
    };
  }
}
