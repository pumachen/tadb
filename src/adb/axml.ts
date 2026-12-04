/**
 * Pure TypeScript Android Binary XML (AXML / ResXMLTree) inspector & patcher.
 * Enables `android:debuggable="true"` on `<application>` in `AndroidManifest.xml`
 * without requiring Java, apktool, or Android SDK build-tools.
 */

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_TYPE = 0x0003;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;

const STRING_POOL_SORTED_FLAG = 1 << 0;
const STRING_POOL_UTF8_FLAG = 1 << 8;

const TYPE_INT_BOOLEAN = 0x12;

export const ANDROID_NAMESPACE = 'http://schemas.android.com/apk/res/android';
export const ANDROID_ATTR_DEBUGGABLE_RES_ID = 0x0101000f;

interface ParsedStringPool {
  readonly chunkOffset: number;
  readonly chunkSize: number;
  readonly flags: number;
  readonly isUtf8: boolean;
  readonly strings: string[];
  readonly styleCount: number;
  readonly styleOffsetsRaw: Buffer;
  readonly stylesDataRaw: Buffer;
}

interface ParsedResourceMap {
  readonly chunkOffset: number;
  readonly chunkSize: number;
  readonly resIds: number[];
}

export interface PatchAxmlResult {
  readonly buffer: Buffer;
  readonly alreadyDebuggable: boolean;
  readonly modified: boolean;
}

function readUtf8Length(buf: Buffer, offset: number): { value: number; next: number } {
  const first = buf[offset]!;
  if ((first & 0x80) !== 0) {
    const second = buf[offset + 1]!;
    return { value: ((first & 0x7f) << 8) | second, next: offset + 2 };
  }
  return { value: first, next: offset + 1 };
}

function writeUtf8Length(len: number): Buffer {
  if (len >= 0x80) {
    return Buffer.from([((len >> 8) & 0x7f) | 0x80, len & 0xff]);
  }
  return Buffer.from([len]);
}

function readUtf16Length(buf: Buffer, offset: number): { value: number; next: number } {
  const first = buf.readUInt16LE(offset);
  if ((first & 0x8000) !== 0) {
    const second = buf.readUInt16LE(offset + 2);
    return { value: ((first & 0x7fff) << 16) | second, next: offset + 4 };
  }
  return { value: first, next: offset + 2 };
}

function writeUtf16Length(len: number): Buffer {
  if (len >= 0x8000) {
    const b = Buffer.alloc(4);
    b.writeUInt16LE(((len >> 16) & 0x7fff) | 0x8000, 0);
    b.writeUInt16LE(len & 0xffff, 2);
    return b;
  }
  const b = Buffer.alloc(2);
  b.writeUInt16LE(len, 0);
  return b;
}

function parseStringPool(buf: Buffer, chunkOffset: number): ParsedStringPool {
  const headerSize = buf.readUInt16LE(chunkOffset + 2);
  const chunkSize = buf.readUInt32LE(chunkOffset + 4);
  const stringCount = buf.readUInt32LE(chunkOffset + 8);
  const styleCount = buf.readUInt32LE(chunkOffset + 12);
  const flags = buf.readUInt32LE(chunkOffset + 16);
  const stringsStart = buf.readUInt32LE(chunkOffset + 20);
  const stylesStart = buf.readUInt32LE(chunkOffset + 24);
  const isUtf8 = (flags & STRING_POOL_UTF8_FLAG) !== 0;

  const offsetsBase = chunkOffset + headerSize;
  const stringsDataBase = chunkOffset + stringsStart;
  const strings: string[] = [];

  for (let i = 0; i < stringCount; i++) {
    const strOffset = buf.readUInt32LE(offsetsBase + i * 4);
    const pos = stringsDataBase + strOffset;
    if (isUtf8) {
      const charLen = readUtf8Length(buf, pos);
      const byteLen = readUtf8Length(buf, charLen.next);
      strings.push(buf.subarray(byteLen.next, byteLen.next + byteLen.value).toString('utf8'));
    } else {
      const charLen = readUtf16Length(buf, pos);
      strings.push(
        buf.subarray(charLen.next, charLen.next + charLen.value * 2).toString('utf16le'),
      );
    }
  }

  const styleOffsetsStart = offsetsBase + stringCount * 4;
  const styleOffsetsRaw =
    styleCount > 0
      ? Buffer.from(buf.subarray(styleOffsetsStart, styleOffsetsStart + styleCount * 4))
      : Buffer.alloc(0);
  const stylesDataRaw =
    styleCount > 0 && stylesStart > 0
      ? Buffer.from(buf.subarray(chunkOffset + stylesStart, chunkOffset + chunkSize))
      : Buffer.alloc(0);

  return {
    chunkOffset,
    chunkSize,
    flags,
    isUtf8,
    strings,
    styleCount,
    styleOffsetsRaw,
    stylesDataRaw,
  };
}

function encodeStringPool(pool: ParsedStringPool, strings: readonly string[]): Buffer {
  const headerSize = 28;
  const stringCount = strings.length;
  const styleCount = pool.styleCount;
  // Clear SORTED_FLAG since appending strings may break sort order.
  const flags = pool.flags & ~STRING_POOL_SORTED_FLAG;

  const stringOffsets = Buffer.alloc(stringCount * 4);
  const encodedParts: Buffer[] = [];
  let dataCursor = 0;

  for (let i = 0; i < stringCount; i++) {
    const s = strings[i]!;
    stringOffsets.writeUInt32LE(dataCursor, i * 4);
    if (pool.isUtf8) {
      const utf8Bytes = Buffer.from(s, 'utf8');
      const entry = Buffer.concat([
        writeUtf8Length(s.length),
        writeUtf8Length(utf8Bytes.length),
        utf8Bytes,
        Buffer.from([0x00]),
      ]);
      encodedParts.push(entry);
      dataCursor += entry.length;
    } else {
      const utf16Bytes = Buffer.from(s, 'utf16le');
      const entry = Buffer.concat([
        writeUtf16Length(s.length),
        utf16Bytes,
        Buffer.from([0x00, 0x00]),
      ]);
      encodedParts.push(entry);
      dataCursor += entry.length;
    }
  }

  const padLen = (4 - (dataCursor % 4)) % 4;
  if (padLen > 0) {
    encodedParts.push(Buffer.alloc(padLen, 0));
    dataCursor += padLen;
  }

  const stringsStart = headerSize + stringCount * 4 + styleCount * 4;
  const stylesStart = styleCount > 0 ? stringsStart + dataCursor : 0;
  const stylesPadLen = styleCount > 0 ? (4 - (pool.stylesDataRaw.length % 4)) % 4 : 0;
  const totalSize =
    stringsStart + dataCursor + (styleCount > 0 ? pool.stylesDataRaw.length + stylesPadLen : 0);

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(RES_STRING_POOL_TYPE, 0);
  header.writeUInt16LE(headerSize, 2);
  header.writeUInt32LE(totalSize, 4);
  header.writeUInt32LE(stringCount, 8);
  header.writeUInt32LE(styleCount, 12);
  header.writeUInt32LE(flags, 16);
  header.writeUInt32LE(stringsStart, 20);
  header.writeUInt32LE(stylesStart, 24);

  const parts: Buffer[] = [header, stringOffsets];
  if (styleCount > 0) {
    parts.push(pool.styleOffsetsRaw);
  }
  parts.push(...encodedParts);
  if (styleCount > 0) {
    parts.push(pool.stylesDataRaw);
    if (stylesPadLen > 0) {
      parts.push(Buffer.alloc(stylesPadLen, 0));
    }
  }

  return Buffer.concat(parts);
}

function parseResourceMap(buf: Buffer, chunkOffset: number): ParsedResourceMap {
  const headerSize = buf.readUInt16LE(chunkOffset + 2);
  const chunkSize = buf.readUInt32LE(chunkOffset + 4);
  const count = Math.floor((chunkSize - headerSize) / 4);
  const resIds: number[] = [];
  for (let i = 0; i < count; i++) {
    resIds.push(buf.readUInt32LE(chunkOffset + headerSize + i * 4));
  }
  return { chunkOffset, chunkSize, resIds };
}

function encodeResourceMap(resIds: readonly number[]): Buffer {
  const headerSize = 8;
  const totalSize = headerSize + resIds.length * 4;
  const out = Buffer.alloc(totalSize);
  out.writeUInt16LE(RES_XML_RESOURCE_MAP_TYPE, 0);
  out.writeUInt16LE(headerSize, 2);
  out.writeUInt32LE(totalSize, 4);
  for (let i = 0; i < resIds.length; i++) {
    out.writeUInt32LE(resIds[i]! >>> 0, headerSize + i * 4);
  }
  return out;
}

interface ParsedAxmlLayout {
  readonly stringPool: ParsedStringPool;
  readonly resMap: ParsedResourceMap | null;
  readonly appElementOffset: number;
  readonly appElementSize: number;
  readonly appHeaderSize: number;
  readonly appAttrStart: number;
  readonly appAttrSize: number;
  readonly appAttrCount: number;
  readonly debuggableAttrIndex: number;
  readonly debuggableValue: boolean | null;
}

function analyzeAxml(buf: Buffer): ParsedAxmlLayout {
  if (buf.length < 8) {
    throw new Error('AndroidManifest.xml 太小，不是有效的二进制 AXML 文件');
  }
  const rootType = buf.readUInt16LE(0);
  const rootHeaderSize = buf.readUInt16LE(2);
  const rootSize = buf.readUInt32LE(4);
  if (rootType !== RES_XML_TYPE) {
    throw new Error(`AndroidManifest.xml 不是二进制 AXML 格式 (type=0x${rootType.toString(16)})`);
  }

  const limit = Math.min(buf.length, rootSize);
  let offset = rootHeaderSize;

  let stringPool: ParsedStringPool | null = null;
  let resMap: ParsedResourceMap | null = null;
  let appElementOffset = -1;
  let appElementSize = 0;
  let appHeaderSize = 0;
  let appAttrStart = 0;
  let appAttrSize = 20;
  let appAttrCount = 0;
  let debuggableAttrIndex = -1;
  let debuggableValue: boolean | null = null;

  while (offset + 8 <= limit) {
    const type = buf.readUInt16LE(offset);
    const headerSize = buf.readUInt16LE(offset + 2);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkSize < 8 || offset + chunkSize > limit) {
      break;
    }

    if (type === RES_STRING_POOL_TYPE && stringPool === null) {
      stringPool = parseStringPool(buf, offset);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE && resMap === null) {
      resMap = parseResourceMap(buf, offset);
    } else if (type === RES_XML_START_ELEMENT_TYPE && stringPool !== null && appElementOffset === -1) {
      const extOffset = offset + headerSize;
      const nsIdx = buf.readInt32LE(extOffset);
      const nameIdx = buf.readInt32LE(extOffset + 4);
      const elemName = nameIdx >= 0 ? stringPool.strings[nameIdx] : undefined;

      if (nsIdx === -1 && elemName === 'application') {
        appElementOffset = offset;
        appElementSize = chunkSize;
        appHeaderSize = headerSize;
        appAttrStart = buf.readUInt16LE(extOffset + 8);
        appAttrSize = buf.readUInt16LE(extOffset + 10);
        appAttrCount = buf.readUInt16LE(extOffset + 12);

        const attrsBase = extOffset + appAttrStart;
        for (let i = 0; i < appAttrCount; i++) {
          const attrOff = attrsBase + i * appAttrSize;
          const attrNsIdx = buf.readInt32LE(attrOff);
          const attrNameIdx = buf.readInt32LE(attrOff + 4);
          const attrResId =
            resMap && attrNameIdx >= 0 && attrNameIdx < resMap.resIds.length
              ? resMap.resIds[attrNameIdx]
              : undefined;
          const attrName = attrNameIdx >= 0 ? stringPool.strings[attrNameIdx] : undefined;
          const attrNs = attrNsIdx >= 0 ? stringPool.strings[attrNsIdx] : undefined;

          const isDebuggableAttr =
            attrResId === ANDROID_ATTR_DEBUGGABLE_RES_ID ||
            (attrName === 'debuggable' && attrNs === ANDROID_NAMESPACE);

          if (isDebuggableAttr) {
            debuggableAttrIndex = i;
            const dataType = buf[attrOff + 15]!;
            const data = buf.readInt32LE(attrOff + 16);
            if (dataType === TYPE_INT_BOOLEAN) {
              debuggableValue = data !== 0;
            } else {
              // Non-boolean (e.g., resource reference) — treat as not explicitly true
              debuggableValue = false;
            }
            break;
          }
        }
      }
    }

    offset += chunkSize;
  }

  if (stringPool === null) {
    throw new Error('AndroidManifest.xml 缺少字符串池 (RES_STRING_POOL_TYPE)');
  }
  if (appElementOffset === -1) {
    throw new Error('AndroidManifest.xml 中未找到 <application> 节点');
  }

  return {
    stringPool,
    resMap,
    appElementOffset,
    appElementSize,
    appHeaderSize,
    appAttrStart,
    appAttrSize,
    appAttrCount,
    debuggableAttrIndex,
    debuggableValue,
  };
}

/**
 * Inspect a binary AndroidManifest.xml buffer and return whether `<application>`
 * has `android:debuggable="true"` (`true`), `"false"` (`false`), or unset (`null`).
 */
export function inspectAxmlDebuggable(data: Uint8Array): boolean | null {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const layout = analyzeAxml(buf);
  return layout.debuggableValue;
}

/**
 * Patch a binary `AndroidManifest.xml` buffer so `<application android:debuggable="true">`.
 */
export function patchAxmlDebuggable(data: Uint8Array): PatchAxmlResult {
  const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data);
  const layout = analyzeAxml(buf);

  // Case 1: Already debuggable="true"
  if (layout.debuggableValue === true) {
    return { buffer: buf, alreadyDebuggable: true, modified: false };
  }

  // Case 2: Attribute exists on <application>, update its typed value in-place
  if (layout.debuggableAttrIndex >= 0) {
    const out = Buffer.from(buf);
    const attrOff =
      layout.appElementOffset +
      layout.appHeaderSize +
      layout.appAttrStart +
      layout.debuggableAttrIndex * layout.appAttrSize;
    out.writeInt32LE(-1, attrOff + 8); // rawValue = -1
    out.writeUInt16LE(8, attrOff + 12); // typedValue.size = 8
    out.writeUInt8(0, attrOff + 14); // typedValue.res0 = 0
    out.writeUInt8(TYPE_INT_BOOLEAN, attrOff + 15); // typedValue.dataType = TYPE_INT_BOOLEAN
    out.writeInt32LE(-1, attrOff + 16); // typedValue.data = 0xffffffff (true)
    return { buffer: out, alreadyDebuggable: false, modified: true };
  }

  // Case 3: Attribute is absent — append to string pool + resource map + <application> attributes
  const nextStrings = [...layout.stringPool.strings];
  const nextResIds = layout.resMap ? [...layout.resMap.resIds] : [];

  let androidNsIdx = nextStrings.indexOf(ANDROID_NAMESPACE);
  if (androidNsIdx === -1) {
    androidNsIdx = nextStrings.length;
    nextStrings.push(ANDROID_NAMESPACE);
  }

  let debuggableIdx = -1;
  for (let i = 0; i < nextResIds.length; i++) {
    if (nextResIds[i] === ANDROID_ATTR_DEBUGGABLE_RES_ID && nextStrings[i] === 'debuggable') {
      debuggableIdx = i;
      break;
    }
  }
  if (debuggableIdx === -1) {
    debuggableIdx = nextStrings.length;
    nextStrings.push('debuggable');
    while (nextResIds.length < debuggableIdx) {
      nextResIds.push(0);
    }
    nextResIds.push(ANDROID_ATTR_DEBUGGABLE_RES_ID);
  }

  const newStringPoolChunk = encodeStringPool(layout.stringPool, nextStrings);
  const newResMapChunk = encodeResourceMap(nextResIds);

  // Build updated <application> START_ELEMENT chunk with the new 20-byte attribute appended
  const oldAppChunk = buf.subarray(
    layout.appElementOffset,
    layout.appElementOffset + layout.appElementSize,
  );
  const attrInsertPos =
    layout.appHeaderSize + layout.appAttrStart + layout.appAttrCount * layout.appAttrSize;
  const newAttr = Buffer.alloc(layout.appAttrSize, 0);
  newAttr.writeInt32LE(androidNsIdx, 0);
  newAttr.writeInt32LE(debuggableIdx, 4);
  newAttr.writeInt32LE(-1, 8); // rawValue = -1
  newAttr.writeUInt16LE(8, 12); // typedValue.size = 8
  newAttr.writeUInt8(0, 14); // typedValue.res0 = 0
  newAttr.writeUInt8(TYPE_INT_BOOLEAN, 15); // TYPE_INT_BOOLEAN
  newAttr.writeInt32LE(-1, 16); // 0xffffffff (true)

  const newAppChunk = Buffer.concat([
    oldAppChunk.subarray(0, attrInsertPos),
    newAttr,
    oldAppChunk.subarray(attrInsertPos),
  ]);
  newAppChunk.writeUInt32LE(newAppChunk.length, 4);
  newAppChunk.writeUInt16LE(layout.appAttrCount + 1, layout.appHeaderSize + 12);

  // Assemble the full AXML document preserving all other chunks verbatim
  const rootHeaderSize = buf.readUInt16LE(2);
  const parts: Buffer[] = [Buffer.from(buf.subarray(0, rootHeaderSize))];

  let cursor = rootHeaderSize;
  const rootEnd = Math.min(buf.length, buf.readUInt32LE(4));
  let resMapEmitted = false;

  while (cursor + 8 <= rootEnd) {
    const chunkSize = buf.readUInt32LE(cursor + 4);
    if (chunkSize < 8 || cursor + chunkSize > rootEnd) break;

    if (cursor === layout.stringPool.chunkOffset) {
      parts.push(newStringPoolChunk);
      if (layout.resMap === null) {
        parts.push(newResMapChunk);
        resMapEmitted = true;
      }
    } else if (layout.resMap !== null && cursor === layout.resMap.chunkOffset) {
      parts.push(newResMapChunk);
      resMapEmitted = true;
    } else if (cursor === layout.appElementOffset) {
      parts.push(newAppChunk);
    } else {
      parts.push(buf.subarray(cursor, cursor + chunkSize));
    }

    cursor += chunkSize;
  }

  if (!resMapEmitted) {
    parts.splice(2, 0, newResMapChunk);
  }

  const finalBuf = Buffer.concat(parts);
  finalBuf.writeUInt32LE(finalBuf.length, 4);
  return { buffer: finalBuf, alreadyDebuggable: false, modified: true };
}
