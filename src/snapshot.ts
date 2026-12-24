export class SnapshotCorruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotCorruptedError';
  }
}

function makeCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();

export function calculateCRC32(bytes: Uint8Array): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export interface SnapshotData {
  version: number;
  createdAt: number;
  checksum: number;
  entries: [string, any][];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class MemorySnapshot {
  public static create(entries: [string, any][]): Uint8Array {
    const version = 1;
    const createdAt = Date.now();
    const payloadStr = JSON.stringify({ version, createdAt, entries });
    const checksum = calculateCRC32(encoder.encode(payloadStr));
    const data: SnapshotData = {
      version,
      createdAt,
      checksum,
      entries
    };
    const jsonStr = JSON.stringify(data);
    return encoder.encode(jsonStr);
  }

  public static restore(bytes: Uint8Array): [string, any][] {
    if (!(bytes instanceof Uint8Array)) {
      throw new SnapshotCorruptedError('Snapshot must be a Uint8Array');
    }

    let data: SnapshotData;
    try {
      const jsonStr = decoder.decode(bytes);
      data = JSON.parse(jsonStr);
    } catch (e: any) {
      throw new SnapshotCorruptedError(`Failed to parse snapshot JSON: ${e.message}`);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SnapshotCorruptedError('Malformed snapshot data: expected object envelope');
    }

    const keys = Object.keys(data);
    if (
      keys.length !== 4 ||
      !Object.prototype.hasOwnProperty.call(data, 'version') ||
      !Object.prototype.hasOwnProperty.call(data, 'createdAt') ||
      !Object.prototype.hasOwnProperty.call(data, 'checksum') ||
      !Object.prototype.hasOwnProperty.call(data, 'entries')
    ) {
      throw new SnapshotCorruptedError('Malformed snapshot envelope: unexpected or missing header fields');
    }

    if (data.version !== 1) {
      throw new SnapshotCorruptedError(`Unsupported snapshot version: ${String(data.version)}`);
    }

    if (typeof data.createdAt !== 'number' || !Number.isSafeInteger(data.createdAt) || data.createdAt < 0) {
      throw new SnapshotCorruptedError('Malformed snapshot data: invalid createdAt timestamp');
    }

    if (
      typeof data.checksum !== 'number' ||
      !Number.isInteger(data.checksum) ||
      data.checksum < 0 ||
      data.checksum > 0xFFFFFFFF
    ) {
      throw new SnapshotCorruptedError('Malformed snapshot data: missing or invalid CRC32 checksum');
    }

    if (!Array.isArray(data.entries)) {
      throw new SnapshotCorruptedError('Malformed snapshot data: missing entries array');
    }

    const payloadStr = JSON.stringify({
      version: data.version,
      createdAt: data.createdAt,
      entries: data.entries
    });
    const computed = calculateCRC32(encoder.encode(payloadStr));
    if (computed !== data.checksum) {
      throw new SnapshotCorruptedError(`Snapshot CRC32 checksum mismatch: expected ${data.checksum}, computed ${computed}`);
    }

    return data.entries;
  }
}
