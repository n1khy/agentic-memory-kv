import { MemorySnapshot } from './snapshot.js';

export interface WalRecord {
  timestamp: number;
  op: 'PUT' | 'DEL';
  key: string;
  value?: any;
}

export interface WalCompactionResult {
  before: number;
  after: number;
  removed: number;
  snapshot: Uint8Array;
}

export class WriteAheadLog {
  private log: WalRecord[] = [];

  public append(op: 'PUT' | 'DEL', key: string, value?: any): void {
    this.log.push({
      timestamp: Date.now(),
      op,
      key,
      value
    });
  }

  public getRecords(): readonly WalRecord[] {
    return this.log;
  }

  public replay(target: { set: (k: string, v: any) => void; delete: (k: string) => void }): number {
    let replayed = 0;
    for (const rec of this.log) {
      if (rec.op === 'PUT') {
        target.set(rec.key, rec.value);
      } else if (rec.op === 'DEL') {
        target.delete(rec.key);
      }
      replayed++;
    }
    return replayed;
  }

  /**
   * Compacts redundant overwrites and tombstones into a minimal log containing
   * only the final live PUT entries, and returns a CRC32-verified snapshot.
   */
  public compact(): WalCompactionResult {
    const before = this.log.length;
    const latest = new Map<string, WalRecord>();

    for (const rec of this.log) {
      if (rec.op === 'PUT') {
        latest.delete(rec.key);
        latest.set(rec.key, rec);
      } else if (rec.op === 'DEL') {
        latest.delete(rec.key);
      }
    }

    const compacted = Array.from(latest.values());
    this.log = compacted;

    const entries: [string, any][] = compacted.map((rec) => [rec.key, rec.value]);
    const snapshot = MemorySnapshot.create(entries);

    return {
      before,
      after: compacted.length,
      removed: before - compacted.length,
      snapshot
    };
  }

  public clear(): void {
    this.log = [];
  }
}
