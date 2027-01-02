/**
 * Decode a concatenation of zstd frames without treating every occurrence of
 * the magic bytes as a frame boundary. A literal magic sequence can occur
 * inside a compressed or raw block, so frame boundaries come from the frame
 * and block headers instead.
 */
import zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
export const ZSTD_MAX_OUTPUT_BYTES = 512 * 1024 * 1024

function zstdFrameEnd(buffer, start) {
  if (buffer.length - start < 5) return -1
  let cursor = start + 4
  const descriptor = buffer[cursor++]
  // Reserved bit 3 must be zero. Bit 4 is unused but must also be ignored by
  // decoders; a literal check here would reject valid future encoders.
  if ((descriptor & 0x08) !== 0) return -1
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  if (!singleSegment) cursor += 1
  cursor += [0, 1, 2, 4][dictionaryFlag]
  const contentSizeBytes = contentSizeFlag === 0
    ? (singleSegment ? 1 : 0)
    : contentSizeFlag === 1 ? 2 : contentSizeFlag === 2 ? 4 : 8
  cursor += contentSizeBytes
  if (cursor > buffer.length) return -1
  let last = false
  while (!last) {
    if (cursor + 3 > buffer.length) return -1
    const header = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16)
    cursor += 3
    last = (header & 1) === 1
    const type = (header >>> 1) & 3
    const size = header >>> 3
    if (type === 3) return -1
    // Raw and compressed blocks carry `size` bytes; an RLE block carries one
    // byte regardless of its decompressed size.
    cursor += type === 1 ? 1 : size
    if (cursor > buffer.length) return -1
  }
  if (checksum) {
    cursor += 4
    if (cursor > buffer.length) return -1
  }
  return cursor
}

/**
 * @param {Buffer} buffer - concatenated zstd frames (optionally skippable frames)
 * @param {{ maxOutputBytes?: number }} options
 * @returns {{ ok: true, text: string } | { ok: false, error: string }}
 */
export function decodeZstdFrames(buffer, { maxOutputBytes = ZSTD_MAX_OUTPUT_BYTES } = {}) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { ok: false, error: 'zstd decompression is unavailable in this runtime' }
  }
  if (buffer.length === 0) return { ok: true, text: '' }
  const chunks = []
  let totalBytes = 0
  let cursor = 0
  let frames = 0
  while (cursor < buffer.length) {
    if (buffer.length - cursor < 4) {
      return { ok: false, error: `truncated zstd frame at byte ${cursor}` }
    }
    const magic = buffer.readUInt32LE(cursor)
    if (magic === ZSTD_MAGIC) {
      const end = zstdFrameEnd(buffer, cursor)
      if (end < 0) return { ok: false, error: `invalid zstd frame at byte ${cursor}` }
      const remaining = maxOutputBytes - totalBytes
      if (remaining <= 0) {
        return { ok: false, error: `zstd output exceeds ${maxOutputBytes} bytes` }
      }
      let bytes
      try {
        bytes = zlib.zstdDecompressSync(buffer.subarray(cursor, end), { maxOutputLength: remaining })
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
          return { ok: false, error: `zstd output exceeds ${maxOutputBytes} bytes` }
        }
        return { ok: false, error: `zstd frame ${frames} at byte ${cursor} could not be decoded: ${String(error?.message ?? error)}` }
      }
      totalBytes += bytes.length
      if (totalBytes > maxOutputBytes) {
        return { ok: false, error: `zstd output exceeds ${maxOutputBytes} bytes` }
      }
      chunks.push(bytes)
      frames += 1
      cursor = end
      continue
    }
    if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC) {
      if (buffer.length - cursor < 8) return { ok: false, error: `truncated skippable zstd frame at byte ${cursor}` }
      const size = buffer.readUInt32LE(cursor + 4)
      if (size > buffer.length - cursor - 8) {
        return { ok: false, error: `truncated skippable zstd frame at byte ${cursor}` }
      }
      cursor += 8 + size
      frames += 1
      continue
    }
    return { ok: false, error: `unexpected bytes after zstd frame at byte ${cursor}` }
  }
  return { ok: true, text: Buffer.concat(chunks, totalBytes).toString('utf8') }
}
