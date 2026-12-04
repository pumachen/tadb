import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { findEocd } from './apk-zip.ts';
import { resolveConfigDir } from './endpoints.ts';

/**
 * Pure TypeScript APK Signature Scheme v2 signer with persistent self-signed RSA-2048
 * X.509 v3 debug certificate (zero Java / keytool / apksigner dependency).
 *
 * Reference: https://source.android.com/docs/security/features/apksigning/v2
 */

const APK_SIG_BLOCK_MAGIC = Buffer.from('APK Sig Block 42', 'ascii');
const APK_SIGNATURE_SCHEME_V2_BLOCK_ID = 0x7109871a;
const SIG_ALG_RSA_PKCS1_V1_5_WITH_SHA256 = 0x0103;
const CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB

export interface DebugSigningKey {
  readonly privateKeyPem: string;
  readonly publicKeySpkiDer: Buffer;
  readonly certDer: Buffer;
}

// ---------------------------------------------------------------------------
// Minimal ASN.1 DER encoder for self-signed X.509 v3 RSA-SHA256 certificate
// ---------------------------------------------------------------------------

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(raw: Buffer): Buffer {
  // Trim redundant leading 0x00 bytes while preserving positive sign bit
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0 && (raw[start + 1]! & 0x80) === 0) {
    start++;
  }
  let slice = raw.subarray(start);
  if ((slice[0]! & 0x80) !== 0) {
    slice = Buffer.concat([Buffer.from([0x00]), slice]);
  }
  return derTag(0x02, slice);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derOid(encodedBytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(encodedBytes));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function formatUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

// OID 1.2.840.113549.1.1.11 (sha256WithRSAEncryption)
const OID_SHA256_WITH_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
// OID 2.5.4.3 (commonName / CN)
const OID_COMMON_NAME = [0x55, 0x04, 0x03];

function buildSelfSignedX509Der(
  privateKeyPem: string,
  publicKeySpkiDer: Buffer,
  commonName = 'tadb Debug',
): Buffer {
  const version = derTag(0xa0, derInteger(Buffer.from([0x02]))); // v3
  const serialBytes = crypto.randomBytes(8);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01; // strictly positive
  const serialNumber = derInteger(serialBytes);

  const sigAlg = derSequence([derOid(OID_SHA256_WITH_RSA), derNull()]);
  const rdnName = derSequence([
    derSet([derSequence([derOid(OID_COMMON_NAME), derUtf8String(commonName)])]),
  ]);

  const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(Date.UTC(2049, 11, 31, 23, 59, 59));
  const validity = derSequence([formatUtcTime(notBefore), formatUtcTime(notAfter)]);

  const tbsCertificate = derSequence([
    version,
    serialNumber,
    sigAlg,
    rdnName, // issuer
    validity,
    rdnName, // subject
    publicKeySpkiDer,
  ]);

  const signature = crypto.sign('RSA-SHA256', tbsCertificate, privateKeyPem);
  return derSequence([tbsCertificate, sigAlg, derBitString(signature)]);
}

/**
 * Generate a fresh in-memory RSA-2048 debug signing key & self-signed X.509 v3 cert.
 */
export function generateDebugSigningKey(commonName = 'tadb Debug'): DebugSigningKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const publicKeySpkiDer = Buffer.from(publicKey);
  const certDer = buildSelfSignedX509Der(privateKey, publicKeySpkiDer, commonName);
  return {
    privateKeyPem: privateKey,
    publicKeySpkiDer,
    certDer,
  };
}

/**
 * Load or lazily create a persistent debug signing key stored under `configDir`.
 * Reusing the same debug certificate ensures Split APKs match and subsequent updates
 * can overwrite previously repacked builds without re-uninstalling.
 */
export async function loadOrCreateDebugSigningKey(
  configDir: string = resolveConfigDir(),
): Promise<DebugSigningKey> {
  const keyFile = path.join(configDir, 'debug-signing-key.json');
  try {
    const raw = await fs.readFile(keyFile, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed['privateKeyPem'] === 'string' &&
      typeof parsed['publicKeySpkiDerBase64'] === 'string' &&
      typeof parsed['certDerBase64'] === 'string'
    ) {
      return {
        privateKeyPem: parsed['privateKeyPem'],
        publicKeySpkiDer: Buffer.from(parsed['publicKeySpkiDerBase64'], 'base64'),
        certDer: Buffer.from(parsed['certDerBase64'], 'base64'),
      };
    }
  } catch {
    // Missing or invalid — generate a new key below
  }

  const key = generateDebugSigningKey();
  await fs.mkdir(configDir, { recursive: true });
  const payload = `${JSON.stringify(
    {
      privateKeyPem: key.privateKeyPem,
      publicKeySpkiDerBase64: key.publicKeySpkiDer.toString('base64'),
      certDerBase64: key.certDer.toString('base64'),
      createdAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  await fs.writeFile(keyFile, payload, { encoding: 'utf8', mode: 0o600 });
  return key;
}

// ---------------------------------------------------------------------------
// APK Signature Scheme v2 encoding, signing & verification
// ---------------------------------------------------------------------------

function lenPrefix32(payload: Buffer): Buffer {
  const out = Buffer.alloc(4 + payload.length);
  out.writeUInt32LE(payload.length >>> 0, 0);
  payload.copy(out, 4);
  return out;
}

function u32le(val: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(val >>> 0, 0);
  return b;
}

function u64le(val: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(val, 0);
  return b;
}

function computeChunkedSha256(sections: readonly Buffer[]): Buffer {
  const chunkDigests: Buffer[] = [];
  const header = Buffer.alloc(5);
  header[0] = 0xa5;

  for (const section of sections) {
    let offset = 0;
    while (offset < section.length) {
      const end = Math.min(offset + CHUNK_SIZE_BYTES, section.length);
      const chunk = section.subarray(offset, end);
      header.writeUInt32LE(chunk.length >>> 0, 1);
      const h = crypto.createHash('sha256');
      h.update(header);
      h.update(chunk);
      chunkDigests.push(h.digest());
      offset = end;
    }
  }

  const topHeader = Buffer.alloc(5);
  topHeader[0] = 0x5a;
  topHeader.writeUInt32LE(chunkDigests.length >>> 0, 1);

  const topHash = crypto.createHash('sha256');
  topHash.update(topHeader);
  for (const d of chunkDigests) {
    topHash.update(d);
  }
  return topHash.digest();
}

/**
 * Sign a clean, aligned APK ZIP buffer using APK Signature Scheme v2.
 */
export function signApkV2(apkZipData: Uint8Array, key: DebugSigningKey): Buffer {
  const buf = Buffer.isBuffer(apkZipData) ? apkZipData : Buffer.from(apkZipData);
  const eocd = findEocd(buf);

  // Strip any existing APK Signing Block if present before Central Directory
  let section1End = eocd.cdOffset;
  if (
    eocd.cdOffset >= 32 &&
    buf.subarray(eocd.cdOffset - 16, eocd.cdOffset).equals(APK_SIG_BLOCK_MAGIC)
  ) {
    const footerSize = buf.readBigUInt64LE(eocd.cdOffset - 24);
    const totalBlockSize = Number(footerSize + 8n);
    if (totalBlockSize > 0 && totalBlockSize <= eocd.cdOffset) {
      section1End = eocd.cdOffset - totalBlockSize;
    }
  }

  const section1 = buf.subarray(0, section1End);
  const section3 = buf.subarray(eocd.cdOffset, eocd.eocdOffset);

  // For v2 digest calculation, EOCD's cdOffset field must equal the offset of the APK Signing Block (= section1End).
  const eocdForDigest = Buffer.from(buf.subarray(eocd.eocdOffset));
  eocdForDigest.writeUInt32LE(section1End >>> 0, 16);

  const topDigest = computeChunkedSha256([section1, section3, eocdForDigest]);

  // signed_data = len32(digests) + len32(certificates) + len32(additional_attributes)
  const digestEntry = lenPrefix32(
    Buffer.concat([u32le(SIG_ALG_RSA_PKCS1_V1_5_WITH_SHA256), lenPrefix32(topDigest)]),
  );
  const digests = lenPrefix32(digestEntry);
  const certificates = lenPrefix32(lenPrefix32(key.certDer));
  const additionalAttributes = lenPrefix32(Buffer.alloc(0));
  const signedData = Buffer.concat([digests, certificates, additionalAttributes]);

  const signatureBytes = crypto.sign('RSA-SHA256', signedData, key.privateKeyPem);
  const sigEntry = lenPrefix32(
    Buffer.concat([u32le(SIG_ALG_RSA_PKCS1_V1_5_WITH_SHA256), lenPrefix32(signatureBytes)]),
  );
  const signatures = lenPrefix32(sigEntry);

  const signer = Buffer.concat([
    lenPrefix32(signedData),
    signatures,
    lenPrefix32(key.publicKeySpkiDer),
  ]);
  const v2BlockValue = lenPrefix32(lenPrefix32(signer));

  const pair = Buffer.concat([
    u64le(BigInt(4 + v2BlockValue.length)),
    u32le(APK_SIGNATURE_SCHEME_V2_BLOCK_ID),
    v2BlockValue,
  ]);

  // size_of_block excludes the leading uint64 size field, includes pairs + trailing uint64 + 16-byte magic
  const sizeOfBlock = BigInt(pair.length + 8 + 16);
  const apkSigningBlock = Buffer.concat([
    u64le(sizeOfBlock),
    pair,
    u64le(sizeOfBlock),
    APK_SIG_BLOCK_MAGIC,
  ]);

  const newCdOffset = section1.length + apkSigningBlock.length;
  const updatedEocd = Buffer.from(buf.subarray(eocd.eocdOffset));
  updatedEocd.writeUInt32LE(newCdOffset >>> 0, 16);

  return Buffer.concat([section1, apkSigningBlock, section3, updatedEocd]);
}

export interface VerifyApkV2Result {
  readonly valid: boolean;
  readonly error?: string;
}

/**
 * Verify an APK Signature Scheme v2 block (digest + RSA-SHA256 signature integrity).
 */
export function verifyApkV2(apkData: Uint8Array): VerifyApkV2Result {
  try {
    const buf = Buffer.isBuffer(apkData) ? apkData : Buffer.from(apkData);
    const eocd = findEocd(buf);

    if (eocd.cdOffset < 32) {
      return { valid: false, error: 'APK 缺少签名块 (APK Signing Block)' };
    }
    const magic = buf.subarray(eocd.cdOffset - 16, eocd.cdOffset);
    if (!magic.equals(APK_SIG_BLOCK_MAGIC)) {
      return { valid: false, error: 'APK Signing Block magic 不匹配' };
    }

    const footerSize = buf.readBigUInt64LE(eocd.cdOffset - 24);
    const totalBlockSize = Number(footerSize + 8n);
    const blockStart = eocd.cdOffset - totalBlockSize;
    if (blockStart < 0) {
      return { valid: false, error: 'APK Signing Block 长度越界' };
    }
    const headerSize = buf.readBigUInt64LE(blockStart);
    if (headerSize !== footerSize) {
      return { valid: false, error: 'APK Signing Block 头尾长度不一致' };
    }

    // Parse ID-value pairs
    let pos = blockStart + 8;
    const pairsEnd = eocd.cdOffset - 24;
    let v2Value: Buffer | null = null;
    while (pos + 12 <= pairsEnd) {
      const pairLen = Number(buf.readBigUInt64LE(pos));
      const pairId = buf.readUInt32LE(pos + 8);
      if (pairId === APK_SIGNATURE_SCHEME_V2_BLOCK_ID) {
        v2Value = buf.subarray(pos + 12, pos + 8 + pairLen);
        break;
      }
      pos += 8 + pairLen;
    }
    if (!v2Value) {
      return { valid: false, error: '未找到 APK Signature Scheme v2 Block' };
    }

    // Unwrap signers -> first signer
    const signersLen = v2Value.readUInt32LE(0);
    const signers = v2Value.subarray(4, 4 + signersLen);
    const signerLen = signers.readUInt32LE(0);
    const signer = signers.subarray(4, 4 + signerLen);

    let sPos = 0;
    const signedDataLen = signer.readUInt32LE(sPos);
    const signedData = signer.subarray(sPos + 4, sPos + 4 + signedDataLen);
    sPos += 4 + signedDataLen;

    const sigsLen = signer.readUInt32LE(sPos);
    const sigs = signer.subarray(sPos + 4, sPos + 4 + sigsLen);
    sPos += 4 + sigsLen;

    const pubKeyLen = signer.readUInt32LE(sPos);
    const pubKeySpkiDer = signer.subarray(sPos + 4, sPos + 4 + pubKeyLen);

    // Extract first signature
    const firstSigLen = sigs.readUInt32LE(0);
    const firstSig = sigs.subarray(4, 4 + firstSigLen);
    const sigAlgId = firstSig.readUInt32LE(0);
    if (sigAlgId !== SIG_ALG_RSA_PKCS1_V1_5_WITH_SHA256) {
      return { valid: false, error: `不支持的签名算法：0x${sigAlgId.toString(16)}` };
    }
    const rawSigLen = firstSig.readUInt32LE(4);
    const rawSig = firstSig.subarray(8, 8 + rawSigLen);

    // Verify RSA signature over signedData
    const pubKeyObj = crypto.createPublicKey({
      key: pubKeySpkiDer,
      format: 'der',
      type: 'spki',
    });
    const sigOk = crypto.verify('RSA-SHA256', signedData, pubKeyObj, rawSig);
    if (!sigOk) {
      return { valid: false, error: 'RSA-SHA256 签名校验失败' };
    }

    // Extract expected digest from signedData and verify chunked SHA-256
    const digestsLen = signedData.readUInt32LE(0);
    const digests = signedData.subarray(4, 4 + digestsLen);
    const firstDigestLen = digests.readUInt32LE(0);
    const firstDigest = digests.subarray(4, 4 + firstDigestLen);
    const expectedDigestLen = firstDigest.readUInt32LE(4);
    const expectedDigest = firstDigest.subarray(8, 8 + expectedDigestLen);

    const section1 = buf.subarray(0, blockStart);
    const section3 = buf.subarray(eocd.cdOffset, eocd.eocdOffset);
    const eocdForDigest = Buffer.from(buf.subarray(eocd.eocdOffset));
    eocdForDigest.writeUInt32LE(blockStart >>> 0, 16);

    const actualDigest = computeChunkedSha256([section1, section3, eocdForDigest]);
    if (!actualDigest.equals(expectedDigest)) {
      return { valid: false, error: 'APK 内容分块 SHA-256 摘要不匹配' };
    }

    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
