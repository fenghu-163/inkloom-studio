import { randomUUID } from 'node:crypto';

/**
 * Chrome Native Messaging Binary Framing Protocol (`uint32LE` UTF-8 byte length + payload).
 *
 * Defends against all 5 Windows/Node pitfalls identified in Round 2 adversarial audit:
 * 1. Uses `Buffer.byteLength(json, 'utf8')`, NEVER `str.length` (Chinese UTF-8 is 3 bytes vs 1 UTF-16 code unit!).
 * 2. Operates on raw `Buffer` accumulator loop — NEVER `stream.setEncoding('utf8')` which corrupts split 3-byte characters & binary headers.
 * 3. Automatically splits Host -> Chrome messages exceeding `768 KB` (`< 1,048,576` 1MB Chrome hard ceiling) into chunked envelopes!
 */

export const CHROME_NATIVE_HOST_MAX_FRAME_BYTES = 1024 * 1024; // 1 MB hard Chrome limit (Host -> Extension)
export const SAFE_CHUNK_PAYLOAD_BYTES = 700 * 1024; // 700 KB safe payload per chunk

export function packSingleFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > CHROME_NATIVE_HOST_MAX_FRAME_BYTES) {
    throw new Error(`Native Messaging single frame (${body.length} bytes) exceeds 1MB Chrome limit`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Encodes an arbitrary JSON-serializable object into one or more binary Native Messaging frames.
 * Payloads larger than `SAFE_CHUNK_PAYLOAD_BYTES` are transparently wrapped into `__inkloom_chunk_v1` frames.
 */
export function encodeNativeMessageFrames(messageObj, { maxChunkBytes = SAFE_CHUNK_PAYLOAD_BYTES } = {}) {
  const fullJson = JSON.stringify(messageObj);
  const fullBytes = Buffer.byteLength(fullJson, 'utf8');

  if (fullBytes <= maxChunkBytes) {
    return [packSingleFrame(messageObj)];
  }

  // Split by UTF-8 safe slices via base64 so multi-byte characters never tear mid-codepoint!
  const b64 = Buffer.from(fullJson, 'utf8').toString('base64');
  const sliceLen = Math.max(1024, Math.floor(maxChunkBytes * 0.85));
  const totalChunks = Math.ceil(b64.length / sliceLen);
  const transferId = `tx_${randomUUID().slice(0, 8)}`;
  const frames = [];

  for (let idx = 0; idx < totalChunks; idx++) {
    frames.push(
      packSingleFrame({
        __inkloom_chunk_v1: true,
        transferId,
        index: idx,
        total: totalChunks,
        dataB64: b64.slice(idx * sliceLen, (idx + 1) * sliceLen),
      })
    );
  }
  return frames;
}

export class NativeFrameDecoder {
  #buf = Buffer.alloc(0);
  #transfers = new Map();
  #maxIncomingBytes;

  constructor({ maxIncomingBytes = 32 * 1024 * 1024 } = {}) {
    this.#maxIncomingBytes = maxIncomingBytes;
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      chunk = Buffer.from(chunk);
    }
    if (chunk.length === 0) return [];
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);

    const messages = [];
    while (this.#buf.length >= 4) {
      const msgLen = this.#buf.readUInt32LE(0);
      if (msgLen > this.#maxIncomingBytes) {
        this.#buf = Buffer.alloc(0);
        throw new Error(`非法 Native Messaging 帧长度: ${msgLen}`);
      }
      if (this.#buf.length < 4 + msgLen) {
        break; // Wait for remaining bytes of split packet
      }

      const bodyBuf = this.#buf.subarray(4, 4 + msgLen);
      this.#buf = this.#buf.subarray(4 + msgLen);

      const parsed = JSON.parse(bodyBuf.toString('utf8'));
      if (parsed && parsed.__inkloom_chunk_v1 === true) {
        const assembled = this.#ingestChunk(parsed);
        if (assembled !== undefined) messages.push(assembled);
      } else {
        messages.push(parsed);
      }
    }
    return messages;
  }

  #ingestChunk(env) {
    const { transferId, index, total, dataB64 } = env;
    if (!transferId || !Number.isInteger(index) || !Number.isInteger(total) || total < 1) return undefined;
    let slot = this.#transfers.get(transferId);
    if (!slot) {
      slot = { parts: new Array(total).fill(null), received: 0, createdAt: Date.now() };
      this.#transfers.set(transferId, slot);
    }
    if (slot.parts[index] === null) {
      slot.parts[index] = String(dataB64 || '');
      slot.received++;
    }
    if (slot.received >= total) {
      this.#transfers.delete(transferId);
      const rawJson = Buffer.from(slot.parts.join(''), 'base64').toString('utf8');
      return JSON.parse(rawJson);
    }
    return undefined;
  }
}
