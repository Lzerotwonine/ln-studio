/**
 * Lightweight in-memory Stale-While-Revalidate (SWR) view cache for LN-Studio.
 * Eliminates empty flashes & layout jitter when switching tabs, paginating, or filtering.
 */

interface CacheEntry<T> {
  data: T
  updatedAt: number
}

const MAX_ENTRIES = 160
const store = new Map<string, CacheEntry<unknown>>()

export function getCached<T>(key: string): T | undefined {
  const entry = store.get(key)
  if (!entry) return undefined
  // Refresh LRU order on read
  store.delete(key)
  store.set(key, entry)
  return entry.data as T
}

export function setCached<T>(key: string, data: T): void {
  if (store.has(key)) {
    store.delete(key)
  }
  store.set(key, { data, updatedAt: Date.now() })
  if (store.size > MAX_ENTRIES) {
    const oldestKey = store.keys().next().value
    if (oldestKey !== undefined) {
      store.delete(oldestKey)
    }
  }
}

export function invalidateCacheKey(key: string): void {
  store.delete(key)
}

export function invalidateCachePrefix(prefix: string): void {
  for (const key of Array.from(store.keys())) {
    if (key.startsWith(prefix)) {
      store.delete(key)
    }
  }
}

export function clearAllViewCache(): void {
  store.clear()
}

export function isDataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}
