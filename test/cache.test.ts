import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgenticMemoryKV } from '../src/cache.js';
import { SnapshotCorruptedError } from '../src/snapshot.js';

describe('AgenticMemoryKV', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should store and retrieve values', () => {
    const cache = new AgenticMemoryKV();
    cache.set(1n, 100n);
    expect(cache.get(1n)).toBe(100n);
    expect(cache.has(1n)).toBe(true);
  });

  it('should return undefined for missing keys', () => {
    const cache = new AgenticMemoryKV();
    expect(cache.get(999n)).toBeUndefined();
    expect(cache.has(999n)).toBe(false);
  });

  it('should evict the least recently used item when max size is reached', () => {
    const cache = new AgenticMemoryKV({ maxSize: 3 });
    cache.set(1n, 100n);
    cache.set(2n, 200n);
    cache.set(3n, 300n);
    
    // 1, 2, 3 are in cache
    cache.get(1n); // 1 is now most recently used
    
    cache.set(4n, 400n); // should evict 2, which is now the least recently used
    
    expect(cache.has(2n)).toBe(false);
    expect(cache.has(1n)).toBe(true);
    expect(cache.has(3n)).toBe(true);
    expect(cache.has(4n)).toBe(true);
  });

  it('should expire items based on default TTL', () => {
    const cache = new AgenticMemoryKV({ defaultTtl: 1000 });
    cache.set(1n, 100n);
    
    expect(cache.get(1n)).toBe(100n);
    
    vi.advanceTimersByTime(1001);
    
    expect(cache.get(1n)).toBeUndefined();
    expect(cache.has(1n)).toBe(false);
  });

  it('should expire items based on overridden TTL', () => {
    const cache = new AgenticMemoryKV({ defaultTtl: 5000 });
    cache.set(1n, 100n, 1000); // Override TTL to 1s
    
    vi.advanceTimersByTime(1001);
    
    expect(cache.get(1n)).toBeUndefined();
  });

  it('should not expire items if TTL is 0', () => {
    const cache = new AgenticMemoryKV({ defaultTtl: 0 });
    cache.set(1n, 100n);
    
    vi.advanceTimersByTime(1000000);
    
    expect(cache.get(1n)).toBe(100n);
  });

  it('should throw an error for invalid max size', () => {
    expect(() => new AgenticMemoryKV({ maxSize: 0 })).toThrow('maxSize must be a positive integer');
  });
  
  it('should clear all items', () => {
    const cache = new AgenticMemoryKV();
    cache.set(1n, 100n);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.has(1n)).toBe(false);
  });

  it('should delete a specific item', () => {
    const cache = new AgenticMemoryKV();
    cache.set(1n, 100n);
    expect(cache.delete(1n)).toBe(true);
    expect(cache.has(1n)).toBe(false);
    expect(cache.delete(1n)).toBe(false);
  });

  it('performs atomic multi-key mset and mget operations', () => {
    const cache = new AgenticMemoryKV();
    cache.mset([
      [10n, 100n],
      [20n, 200n],
      [30n, 300n]
    ]);

    expect(cache.size).toBe(3);
    const results = cache.mget([10n, 99n, 30n]);
    expect(results).toEqual([100n, undefined, 300n]);
  });

  it('prunes only expired entries and preserves live and permanent entries', () => {
    const cache = new AgenticMemoryKV();
    cache.set(1n, 10n, 500);
    cache.set(2n, 20n, 1000);
    cache.set(3n, 30n, 5000);
    cache.set(4n, 40n, 0); // permanent

    vi.advanceTimersByTime(1500);

    expect(cache.pruneExpired()).toBe(2);
    expect(cache.size).toBe(2);
    expect(cache.has(1n)).toBe(false);
    expect(cache.has(2n)).toBe(false);
    expect(cache.get(3n)).toBe(30n);
    expect(cache.get(4n)).toBe(40n);
    expect(cache.pruneExpired()).toBe(0);
  });

  it('creates and restores a full snapshot round-trip including TTL filtering', () => {
    const source = new AgenticMemoryKV({ maxSize: 10 });
    source.set(1n, 101n, 0);
    source.set(2n, 202n, 5000);
    source.set(3n, 303n, 100);

    const snapshot = source.createSnapshot();

    vi.advanceTimersByTime(500);

    const target = new AgenticMemoryKV({ maxSize: 10 });
    target.set(99n, 999n);

    const restoredCount = target.restoreFromSnapshot(snapshot);
    expect(restoredCount).toBe(2);
    expect(target.size).toBe(2);
    expect(target.has(99n)).toBe(false);
    expect(target.get(1n)).toBe(101n);
    expect(target.get(2n)).toBe(202n);
    expect(target.has(3n)).toBe(false);
  });

  it('rejects corrupted snapshot bytes without mutating live KV state', () => {
    const cache = new AgenticMemoryKV({ maxSize: 5 });
    cache.set(1n, 10n);
    cache.set(2n, 20n);

    const snapshot = cache.createSnapshot();
    const corrupted = new Uint8Array(snapshot);
    corrupted[corrupted.length - 10] ^= 0xFF;

    expect(() => cache.restoreFromSnapshot(corrupted)).toThrow(SnapshotCorruptedError);
    expect(cache.size).toBe(2);
    expect(cache.get(1n)).toBe(10n);
    expect(cache.get(2n)).toBe(20n);
  });

  it('rejects snapshot exceeding cache maxSize without mutating live KV state', () => {
    const large = new AgenticMemoryKV({ maxSize: 5 });
    large.set(1n, 10n);
    large.set(2n, 20n);
    large.set(3n, 30n);
    const snapshot = large.createSnapshot();

    const small = new AgenticMemoryKV({ maxSize: 2 });
    small.set(42n, 420n);

    expect(() => small.restoreFromSnapshot(snapshot)).toThrow('exceeds cache maxSize');
    expect(small.size).toBe(1);
    expect(small.get(42n)).toBe(420n);
  });

  it('enforces boundary guards on key, value, ttl, and maxSize', () => {
    const cache = new AgenticMemoryKV({ maxSize: 4 });
    expect(() => new AgenticMemoryKV({ maxSize: -1 })).toThrow('maxSize must be a positive integer');
    expect(() => new AgenticMemoryKV({ maxSize: 1.5 })).toThrow('maxSize must be a positive integer');
    expect(() => cache.set(-1n, 1n)).toThrow();
    expect(() => cache.set(1n << 63n, 1n)).toThrow();
    expect(() => cache.set(1n, -(1n << 63n) - 1n)).toThrow();
    expect(() => cache.set(1n, 10n, -5)).toThrow();
    expect(() => cache.set(1n, 10n, Number.NaN)).toThrow();
    expect(() => cache.set(1n, 10n, Number.POSITIVE_INFINITY)).toThrow();
  });
});
