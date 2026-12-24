import { describe, it, expect, vi } from 'vitest';
import { WriteAheadLog } from '../src/wal';
import { MemorySnapshot } from '../src/snapshot';

describe('WriteAheadLog', () => {
  it('appends records and replays state faithfully', () => {
    const wal = new WriteAheadLog();
    wal.append('PUT', 'a', 1);
    wal.append('PUT', 'b', 2);
    wal.append('DEL', 'a');

    expect(wal.getRecords().length).toBe(3);

    const mockTarget = {
      set: vi.fn(),
      delete: vi.fn()
    };

    const count = wal.replay(mockTarget);
    expect(count).toBe(3);
    expect(mockTarget.set).toHaveBeenCalledWith('a', 1);
    expect(mockTarget.set).toHaveBeenCalledWith('b', 2);
    expect(mockTarget.delete).toHaveBeenCalledWith('a');
  });

  it('compacts redundant overwrites and tombstones while preserving final state', () => {
    const wal = new WriteAheadLog();
    wal.append('PUT', 'a', 1);
    wal.append('PUT', 'b', 2);
    wal.append('PUT', 'a', 10);
    wal.append('PUT', 'c', 3);
    wal.append('DEL', 'b');
    wal.append('PUT', 'a', 100);
    wal.append('DEL', 'ghost');

    const result = wal.compact();
    expect(result.before).toBe(7);
    expect(result.after).toBe(2);
    expect(result.removed).toBe(5);
    expect(wal.getRecords().length).toBe(2);

    const replayed = new Map<string, any>();
    const count = wal.replay({
      set: (k, v) => replayed.set(k, v),
      delete: (k) => replayed.delete(k)
    });

    expect(count).toBe(2);
    expect(replayed.get('a')).toBe(100);
    expect(replayed.get('c')).toBe(3);
    expect(replayed.has('b')).toBe(false);
    expect(replayed.has('ghost')).toBe(false);

    const restored = MemorySnapshot.restore(result.snapshot);
    expect(new Map(restored)).toEqual(replayed);
  });
});
