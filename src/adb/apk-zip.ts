import zlib from 'node:zlib';

/**
 * Pure TypeScript APK ZIP reader/writer with Android zipalign support:
 * - Preserves raw compressed streams for untouched entries (fast even on large APKs)
 * - Strips old v1 JAR signature entries under META-INF/
 * - Aligns STORED entries: 16384-byte alignment for `.so` native libraries (satisfies
 *   both 4KB and 16KB page-size Android 15+ devices), 4-byte alignment for all other
 *   STORED entries (including `resources.arsc`, required on Android 11+ / API 30+).
 */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const V1_SIG_FILE_RE = /^META-INF\/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$/i;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEocd {
  readonly eocdOffset: number;
  readonly totalEntries: number;
  readonly cdSize: number;
  readonly cdOffset: number;
  readonly comment: Buffer;
}

export interface ZipEntryRecord {
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly modTime: number;
  readonly modDate: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly internalAttr: number;
  readonly externalAttr: number;
  readonly cdExtra: Buffer;
  readonly lfhExtra: Buffer;
  readonly comment: Buffer;
  readonly rawData: Buffer;
  readonly dataOffset: number;
}

export interface ParsedZip {
  readonly eocd: ZipEocd;
  readonly entries: ZipEntryRecord[];
}

export function findEocd(buf: Buffer): ZipEocd {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen !== buf.length) continue;

    return {
      eocdOffset: pos,
      totalEntries: buf.readUInt16LE(pos + 10),
      cdSize: buf.readUInt32LE(pos + 12),
      cdOffset: buf.readUInt32LE(pos + 16),
      comment: buf.subarray(pos + 22, pos + 22 + commentLen),
    };
  }
  throw new Error('无效的 APK/ZIP 文件：未找到 End of Central Directory (EOCD)');
}

export function parseZip(data: Uint8Array): ParsedZip {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const eocd = findEocd(buf);

  if (eocd.cdOffset === 0xffffffff || eocd.cdSize === 0xffffffff) {
    throw new Error('暂不支持超过 4GB 的 ZIP64 APK 文件');
  }

  const entries: ZipEntryRecord[] = [];
  let pos = eocd.cdOffset;
  const cdEnd = eocd.cdOffset + eocd.cdSize;

  for (let i = 0; i < eocd.totalEntries; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error(`APK Central Directory 在第 ${i} 项处损坏`);
    }

    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const versionNeeded = buf.readUInt16LE(pos + 6);
    const flags = buf.readUInt16LE(pos + 8);
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const entryCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const internalAttr = buf.readUInt16LE(pos + 36);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = nameBytes.toString('utf8');
    const cdExtra = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    const comment = buf.subarray(
      pos + 46 + nameLen + extraLen,
      pos + 46 + nameLen + extraLen + commentLen,
    );

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`APK Local File Header 损坏：${name}`);
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const lfhExtra = buf.subarray(
      localHeaderOffset + 30 + lfhNameLen,
      localHeaderOffset + 30 + lfhNameLen + lfhExtraLen,
    );
    const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataOffset + compressedSize > buf.length) {
      throw new Error(`APK 条目数据越界：${name}`);
    }
    const rawData = buf.subarray(dataOffset, dataOffset + compressedSize);

    entries.push({
      name,
      nameBytes,
      versionMadeBy,
      versionNeeded,
      flags,
      compressionMethod,
      modTime,
      modDate,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      internalAttr,
      externalAttr,
      cdExtra,
      lfhExtra,
      comment,
      rawData,
      dataOffset,
    });

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return { eocd, entries };
}

export function readZipEntryData(entry: ZipEntryRecord): Buffer {
  if (entry.compressionMethod === 0) {
    return Buffer.from(entry.rawData);
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(entry.rawData);
  }
  throw new Error(`不支持的 ZIP 压缩算法 (${entry.compressionMethod})：${entry.name}`);
}

export interface RebuildApkOptions {
  /** Map of entry name -> replacement uncompressed bytes (e.g. `AndroidManifest.xml`). */
  readonly replacements?: Readonly<Record<string, Uint8Array>>;
  /** Strip old v1 JAR signature files in META-INF/ (default true). */
  readonly stripV1Signatures?: boolean;
}

/**
 * Rebuild an APK ZIP archive with optional file replacements, stripping old v1 signatures,
 * and applying Android zipalign (16KB for stored `.so`, 4B for all other stored entries).
 */
export function rebuildApkZip(data: Uint8Array, options: RebuildApkOptions = {}): Buffer {
  const parsed = parseZip(data);
  const stripV1 = options.stripV1Signatures ?? true;
  const replacements = options.replacements ?? {};

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  let writtenEntries = 0;

  for (const entry of parsed.entries) {
    if (stripV1 && V1_SIG_FILE_RE.test(entry.name)) {
      continue;
    }

    let compressionMethod = entry.compressionMethod;
    let entryCrc = entry.crc32;
    let uncompressedSize = entry.uncompressedSize;
    let compressedSize = entry.compressedSize;
    let rawData = entry.rawData;

    const replacement = replacements[entry.name];
    if (replacement !== undefined) {
      const plain = Buffer.isBuffer(replacement) ? replacement : Buffer.from(replacement);
      entryCrc = crc32(plain);
      uncompressedSize = plain.length;
      if (compressionMethod === 0) {
        rawData = plain;
      } else {
        compressionMethod = 8;
        rawData = zlib.deflateRawSync(plain, { level: 6 });
      }
      compressedSize = rawData.length;
    }

    // Clear data-descriptor flag (bit 3) since exact sizes & CRC are written directly to LFH.
    const cleanFlags = entry.flags & ~0x0008;

    // For STORED entries, align data start to 16384B (for .so) or 4B (for resources.arsc etc.)
    // by adding zero-padding bytes into the Local File Header's extra field.
    let lfhExtra: Buffer = Buffer.alloc(0);
    if (compressionMethod === 0) {
      const alignment = entry.name.toLowerCase().endsWith('.so') ? 16384 : 4;
      const baseDataPos = offset + 30 + entry.nameBytes.length;
      const rem = baseDataPos % alignment;
      const padLen = rem === 0 ? 0 : alignment - rem;
      if (padLen > 0) {
        lfhExtra = Buffer.alloc(padLen, 0);
      }
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(entry.versionNeeded || 20, 4);
    lfh.writeUInt16LE(cleanFlags, 6);
    lfh.writeUInt16LE(compressionMethod, 8);
    lfh.writeUInt16LE(entry.modTime, 10);
    lfh.writeUInt16LE(entry.modDate, 12);
    lfh.writeUInt32LE(entryCrc >>> 0, 14);
    lfh.writeUInt32LE(compressedSize >>> 0, 18);
    lfh.writeUInt32LE(uncompressedSize >>> 0, 22);
    lfh.writeUInt16LE(entry.nameBytes.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    const localHeaderOffset = offset;
    localParts.push(lfh, entry.nameBytes, lfhExtra, rawData);
    offset += 30 + entry.nameBytes.length + lfhExtra.length + rawData.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(entry.versionMadeBy || 20, 4);
    cd.writeUInt16LE(entry.versionNeeded || 20, 6);
    cd.writeUInt16LE(cleanFlags, 8);
    cd.writeUInt16LE(compressionMethod, 10);
    cd.writeUInt16LE(entry.modTime, 12);
    cd.writeUInt16LE(entry.modDate, 14);
    cd.writeUInt32LE(entryCrc >>> 0, 16);
    cd.writeUInt32LE(compressedSize >>> 0, 20);
    cd.writeUInt32LE(uncompressedSize >>> 0, 24);
    cd.writeUInt16LE(entry.nameBytes.length, 28);
    cd.writeUInt16LE(entry.cdExtra.length, 30);
    cd.writeUInt16LE(entry.comment.length, 32);
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(entry.internalAttr, 36);
    cd.writeUInt32LE(entry.externalAttr >>> 0, 38);
    cd.writeUInt32LE(localHeaderOffset >>> 0, 42);

    cdParts.push(cd, entry.nameBytes, entry.cdExtra, entry.comment);
    writtenEntries++;
  }

  const cdOffset = offset;
  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(writtenEntries, 8);
  eocd.writeUInt16LE(writtenEntries, 10);
  eocd.writeUInt32LE(cdBuffer.length >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

/**
 * Helper to create a minimal ZIP buffer from named entries (useful for tests).
 */
export function buildSimpleZip(
  files: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array; readonly store?: boolean }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const plain = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const nameBytes = Buffer.from(f.name, 'utf8');
    const method = f.store ? 0 : 8;
    const rawData = f.store ? plain : zlib.deflateRawSync(plain);
    const entryCrc = crc32(plain);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(entryCrc >>> 0, 14);
    lfh.writeUInt32LE(rawData.length >>> 0, 18);
    lfh.writeUInt32LE(plain.length >>> 0, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localOffset = offset;
    localParts.push(lfh, nameBytes, rawData);
    offset += 30 + nameBytes.length + rawData.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(entryCrc >>> 0, 16);
    cd.writeUInt32LE(rawData.length >>> 0, 20);
    cd.writeUInt32LE(plain.length >>> 0, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(localOffset >>> 0, 42);
    cdParts.push(cd, nameBytes);
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}
