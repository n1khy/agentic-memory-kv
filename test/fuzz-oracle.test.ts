import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgenticMemoryKV } from '../src/cache.js';
import { MemorySnapshot } from '../src/snapshot.js';

/**
 * Deterministic seeded PRNG (Mulberry32).
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;

interface OracleEntry {
  value: bigint;
  expiry: bigint; // 0n = permanent
}

function buildKeyspace(): bigint[] {
  const keys: bigint[] = [];
  for (let i = 0; i < 60; i++) {
    keys.push(BigInt(i));
  }
  // Signed 64-bit boundary and negative keys (excluding sentinel -1n)
  keys.push(-2n, -42n, MIN_I64, MAX_I64);
  return keys;
}

function pruneOracle(oracle: Map<bigint, OracleEntry>, now: bigint): number {
  let pruned = 0;
  for (const [k, entry] of oracle) {
    if (entry.expiry !== 0n && entry.expiry <= now) {
      oracle.delete(k);
      pruned++;
    }
  }
  return pruned;
}

function countLiveOracle(oracle: Map<bigint, OracleEntry>, now: bigint): number {
  let count = 0;
  for (const entry of oracle.values()) {
    if (entry.expiry === 0n || entry.expiry > now) count++;
  }
  return count;
}

function snapshotLiveState(kv: AgenticMemoryKV, keys: bigint[]): Map<bigint, bigint> {
  const state = new Map<bigint, bigint>();
  for (const key of keys) {
    const val = kv.get(key);
    if (val !== undefined) {
      state.set(key, val);
    }
  }
  return state;
}

function assertFullParity(
  kv: AgenticMemoryKV,
  oracle: Map<bigint, OracleEntry>,
  keys: bigint[],
  context: string
): void {
  const now = BigInt(Date.now());
  const expectedLive = countLiveOracle(oracle, now);
  // Ensure expired entries in oracle are cleaned before checking every key
  for (const key of keys) {
    const expected = oracle.get(key);
    const isExpired = expected !== undefined && expected.expiry !== 0n && expected.expiry <= now;
    if (isExpired) {
      oracle.delete(key);
    }
    const actualVal = kv.get(key);
    const expectedVal = isExpired ? undefined : expected?.value;
    expect(actualVal, `${context}: key=${key}`).toBe(expectedVal);
  }
  expect(kv.size, `${context}: size mismatch (expectedLive=${expectedLive})`).toBe(oracle.size);
}

describe('Differential Fuzz Oracle & Snapshot Corruption Suite', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains exact parity with reference Map over 1,500 deterministic operations + snapshot round-trips', () => {
    const rng = createRng(0xC0FFEE42);
    const keys = buildKeyspace();
    const defaultTtl = 0;
    const kv = new AgenticMemoryKV({ maxSize: keys.length + 16, defaultTtl });
    const oracle = new Map<bigint, OracleEntry>();

    const OPS = 1500;
    for (let step = 0; step < OPS; step++) {
      const op = randInt(rng, 0, 99);
      const key = keys[randInt(rng, 0, keys.length - 1)];
      const now = BigInt(Date.now());

      if (op < 35) {
        // set
        const value =
          op === 0
            ? MIN_I64
            : op === 1
              ? MAX_I64
              : BigInt(randInt(rng, -1_000_000, 1_000_000));
        const ttlChoice = randInt(rng, 0, 4);
        let ttl: number | undefined;
        let expectedExpiry: bigint;
        if (ttlChoice === 0) {
          ttl = undefined;
          expectedExpiry = defaultTtl > 0 ? now + BigInt(defaultTtl) : 0n;
        } else if (ttlChoice === 1) {
          ttl = 0;
          expectedExpiry = 0n;
        } else if (ttlChoice === 2) {
          ttl = randInt(rng, 1, 50);
          expectedExpiry = now + BigInt(ttl);
        } else {
          ttl = randInt(rng, 51, 5000);
          expectedExpiry = now + BigInt(ttl);
        }
        kv.set(key, value, ttl);
        oracle.set(key, { value, expiry: expectedExpiry });
        // Note: kv lazily prunes expired entries on read/pruneExpired;
        // check size only matches live count once expired entries are accounted for.
        expect(kv.size, `step ${step} set(${key}): kv.size < live`).toBeGreaterThanOrEqual(
          countLiveOracle(oracle, BigInt(Date.now()))
        );
      } else if (op < 55) {
        // get
        const entry = oracle.get(key);
        let expectedVal: bigint | undefined;
        if (entry) {
          if (entry.expiry !== 0n && entry.expiry <= now) {
            oracle.delete(key);
            expectedVal = undefined;
          } else {
            expectedVal = entry.value;
          }
        }
        const actualVal = kv.get(key);
        expect(actualVal, `step ${step} get(${key})`).toBe(expectedVal);
      } else if (op < 70) {
        // has
        const entry = oracle.get(key);
        let expectedHas = false;
        if (entry) {
          if (entry.expiry !== 0n && entry.expiry <= now) {
            oracle.delete(key);
            expectedHas = false;
          } else {
            expectedHas = true;
          }
        }
        expect(kv.has(key), `step ${step} has(${key})`).toBe(expectedHas);
      } else if (op < 82) {
        // del
        // AgenticMemoryKV.delete() removes a node even if it was already expired,
        // returning true if the node still existed in the table.
        const oracleHadKey = oracle.has(key);
        const actualDeleted = kv.delete(key);
        oracle.delete(key);
        expect(actualDeleted, `step ${step} delete(${key})`).toBe(oracleHadKey);
      } else if (op < 90) {
        // pruneExpired
        const expectedPruned = pruneOracle(oracle, now);
        const actualPruned = kv.pruneExpired();
        expect(actualPruned, `step ${step} pruneExpired()`).toBe(expectedPruned);
        expect(kv.size, `step ${step} size after pruneExpired`).toBe(oracle.size);
      } else if (op < 97) {
        // advance clock (trigger TTL expirations)
        const delta = randInt(rng, 1, 100);
        vi.advanceTimersByTime(delta);
      } else {
        // periodic snapshot/restore round-trip verifying zero drift
        const snap = kv.createSnapshot();
        const fresh = new AgenticMemoryKV({ maxSize: keys.length + 16, defaultTtl });
        const restoredCount = fresh.restoreFromSnapshot(snap);
        const liveCount = countLiveOracle(oracle, BigInt(Date.now()));
        expect(restoredCount, `step ${step} fresh.restoreFromSnapshot count`).toBe(liveCount);
        assertFullParity(fresh, new Map(oracle), keys, `step ${step} fresh after restore`);

        // Also restore back into live kv
        const selfRestored = kv.restoreFromSnapshot(snap);
        expect(selfRestored, `step ${step} kv.restoreFromSnapshot count`).toBe(liveCount);
        assertFullParity(kv, oracle, keys, `step ${step} kv after self-restore`);
      }

      // Every 100 steps verify exact full-keyspace parity
      if ((step + 1) % 100 === 0) {
        assertFullParity(kv, oracle, keys, `checkpoint step ${step + 1}`);
      }
    }

    assertFullParity(kv, oracle, keys, 'final');
  });

  it('maintains exact LRU + TTL parity with ordered reference Map over 1,000 evicted operations', () => {
    const rng = createRng(0xBADC0DE1);
    const maxSize = 16;
    const keys: bigint[] = [];
    for (let i = 0; i < 40; i++) keys.push(BigInt(i));

    const kv = new AgenticMemoryKV({ maxSize, defaultTtl: 0 });
    // Reference Map ordered from LRU (first) to MRU (last)
    const oracle = new Map<bigint, OracleEntry>();

    function touchOracle(key: bigint, entry: OracleEntry) {
      oracle.delete(key);
      oracle.set(key, entry);
    }

    const OPS = 1000;
    for (let step = 0; step < OPS; step++) {
      const op = randInt(rng, 0, 99);
      const key = keys[randInt(rng, 0, keys.length - 1)];
      const now = BigInt(Date.now());

      if (op < 40) {
        const value = BigInt(randInt(rng, -50_000, 50_000));
        const ttl = randInt(rng, 0, 2) === 0 ? 0 : randInt(rng, 10, 200);
        const expiry = ttl > 0 ? now + BigInt(ttl) : 0n;

        kv.set(key, value, ttl);
        if (oracle.has(key)) {
          touchOracle(key, { value, expiry });
        } else {
          if (oracle.size >= maxSize) {
            const lruKey = oracle.keys().next().value!;
            oracle.delete(lruKey);
          }
          oracle.set(key, { value, expiry });
        }
        expect(kv.size, `lru step ${step} set(${key})`).toBe(oracle.size);
      } else if (op < 65) {
        const entry = oracle.get(key);
        let expected: bigint | undefined;
        if (entry) {
          if (entry.expiry !== 0n && entry.expiry <= now) {
            oracle.delete(key);
            expected = undefined;
          } else {
            touchOracle(key, entry);
            expected = entry.value;
          }
        }
        expect(kv.get(key), `lru step ${step} get(${key})`).toBe(expected);
        expect(kv.size, `lru step ${step} size after get`).toBe(oracle.size);
      } else if (op < 80) {
        const oracleHad = oracle.has(key);
        expect(kv.delete(key), `lru step ${step} del(${key})`).toBe(oracleHad);
        oracle.delete(key);
        expect(kv.size, `lru step ${step} size after del`).toBe(oracle.size);
      } else if (op < 90) {
        const expectedPruned = pruneOracle(oracle, now);
        expect(kv.pruneExpired(), `lru step ${step} pruneExpired`).toBe(expectedPruned);
        expect(kv.size, `lru step ${step} size after prune`).toBe(oracle.size);
      } else if (op < 96) {
        vi.advanceTimersByTime(randInt(rng, 1, 60));
      } else {
        const snap = kv.createSnapshot();
        const fresh = new AgenticMemoryKV({ maxSize, defaultTtl: 0 });
        const count = fresh.restoreFromSnapshot(snap);
        const expectedLive = countLiveOracle(oracle, BigInt(Date.now()));
        expect(count, `lru step ${step} restore count`).toBe(expectedLive);
        for (const k of keys) {
          const entry = oracle.get(k);
          const exp =
            entry && (entry.expiry === 0n || entry.expiry > BigInt(Date.now()))
              ? entry.value
              : undefined;
          expect(fresh.get(k), `lru step ${step} fresh get(${k})`).toBe(exp);
        }
      }
    }
  });

  it('rejects every single-byte mutation and truncation of a snapshot without corrupting live KV state', () => {
    const kv = new AgenticMemoryKV({ maxSize: 16 });
    const trackedKeys = [1n, 2n, 3n, -42n, MAX_I64, 99n];
    kv.set(1n, 1001n, 0);
    kv.set(2n, -2002n, 60_000);
    kv.set(3n, MIN_I64, 0);
    kv.set(-42n, 424242n, 120_000);
    kv.set(MAX_I64, -7n, 0);

    const validSnapshot = kv.createSnapshot();
    const expectedSize = kv.size;
    const expectedState = snapshotLiveState(kv, trackedKeys);

    // 1. Systematically mutate EVERY byte position (header, createdAt, version, checksum, payload)
    for (let i = 0; i < validSnapshot.length; i++) {
      const mutated = new Uint8Array(validSnapshot);
      mutated[i] ^= 0x01;
      expect(
        () => kv.restoreFromSnapshot(mutated),
        `single-bit flip at byte ${i} (orig=0x${validSnapshot[i].toString(16)}, char='${String.fromCharCode(validSnapshot[i])}') should throw`
      ).toThrow();
      expect(kv.size, `size corrupted after bit-flip at byte ${i}`).toBe(expectedSize);
      expect(snapshotLiveState(kv, trackedKeys), `state corrupted after bit-flip at byte ${i}`).toEqual(expectedState);
    }

    // 2. XOR 0xFF sweep across representative header, checksum, and payload positions
    for (let i = 0; i < validSnapshot.length; i += Math.max(1, Math.floor(validSnapshot.length / 25))) {
      const mutated = new Uint8Array(validSnapshot);
      mutated[i] ^= 0xFF;
      expect(
        () => kv.restoreFromSnapshot(mutated),
        `0xFF mutation at byte ${i} should throw`
      ).toThrow();
      expect(kv.size).toBe(expectedSize);
    }

    // 3. Truncation sweep at multiple lengths including 0, header boundaries, and length - 1
    const truncationLengths = [
      0,
      1,
      2,
      4,
      8,
      16,
      32,
      Math.floor(validSnapshot.length / 4),
      Math.floor(validSnapshot.length / 2),
      Math.floor((validSnapshot.length * 3) / 4),
      validSnapshot.length - 5,
      validSnapshot.length - 2,
      validSnapshot.length - 1
    ];
    for (const len of truncationLengths) {
      if (len < 0 || len >= validSnapshot.length) continue;
      const truncated = validSnapshot.subarray(0, len);
      expect(
        () => kv.restoreFromSnapshot(truncated),
        `truncation at length ${len} should throw`
      ).toThrow();
      expect(kv.size, `size corrupted after truncation at length ${len}`).toBe(expectedSize);
      expect(snapshotLiveState(kv, trackedKeys), `state corrupted after truncation at length ${len}`).toEqual(expectedState);
    }

    // 4. Header/field tampering: stripped checksum, bad version, duplicate keys
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const parsed = JSON.parse(decoder.decode(validSnapshot));

    const withoutChecksum = { ...parsed };
    delete withoutChecksum.checksum;
    expect(
      () => kv.restoreFromSnapshot(encoder.encode(JSON.stringify(withoutChecksum))),
      'snapshot with stripped checksum should throw'
    ).toThrow();
    expect(kv.size).toBe(expectedSize);

    const wrongVersion = { ...parsed, version: 99 };
    expect(
      () => kv.restoreFromSnapshot(encoder.encode(JSON.stringify(wrongVersion))),
      'snapshot with invalid version should throw'
    ).toThrow();
    expect(kv.size).toBe(expectedSize);

    const tamperedCreatedAt = { ...parsed, createdAt: parsed.createdAt + 1 };
    expect(
      () => kv.restoreFromSnapshot(encoder.encode(JSON.stringify(tamperedCreatedAt))),
      'snapshot with tampered createdAt should throw'
    ).toThrow();
    expect(kv.size).toBe(expectedSize);
    expect(snapshotLiveState(kv, trackedKeys)).toEqual(expectedState);
  });

  it('rejects valid-CRC snapshot containing duplicate keys without corrupting live KV state', () => {
    const kv = new AgenticMemoryKV({ maxSize: 10 });
    kv.set(1n, 10n);
    kv.set(2n, 20n);

    const duplicateEntries: [string, { value: string; expiry: string }][] = [
      ['5', { value: '50', expiry: '0' }],
      ['5', { value: '99', expiry: '0' }]
    ];
    const dupSnapshot = MemorySnapshot.create(duplicateEntries);

    expect(() => kv.restoreFromSnapshot(dupSnapshot)).toThrow();
    expect(kv.size).toBe(2);
    expect(kv.get(1n)).toBe(10n);
    expect(kv.get(2n)).toBe(20n);
  });
});
