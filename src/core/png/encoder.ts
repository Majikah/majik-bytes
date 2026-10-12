import { concatBuffers } from "../utils.js";
import { adler32, crc32 } from "./utils.js";

/**
 * Encodes raw RGBA pixel data into a PNG byte sequence.
 *
 * The encoder produces a PNG containing:
 * - an 8-byte PNG signature;
 * - an `IHDR` chunk for an 8-bit RGBA image;
 * - a single compressed `IDAT` chunk;
 * - an `IEND` chunk.
 *
 * Each scanline is stored with PNG filter type `0` (no filter) before being
 * compressed with DEFLATE and wrapped in a zlib stream.
 *
 * @param rgba - Raw RGBA pixel data, with four bytes per pixel.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns The encoded PNG as a Uint8Array.
 */
export async function encodePNG(
  rgba: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = buildIHDR(width, height);

  const rowBytes = width * 4;
  const scanBuf = new ArrayBuffer(height * (1 + rowBytes));
  const scanlines = new Uint8Array(scanBuf) as Uint8Array;

  for (let y = 0; y < height; y++) {
    const dest = y * (1 + rowBytes);
    scanlines[dest] = 0x00;
    scanlines.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dest + 1);
  }

  const compressed = await deflateRaw(scanlines);
  const zlibData = wrapZlib(compressed, scanlines);
  const idat = buildChunk("IDAT", zlibData);
  const iend = buildChunk(
    "IEND",
    new Uint8Array(new ArrayBuffer(0)) as Uint8Array,
  );

  return concatBuffers([sig, ihdr, idat, iend]);
}

/**
 * Builds the PNG `IHDR` chunk for an 8-bit RGBA image.
 *
 * The generated header uses:
 * - 8 bits per channel;
 * - colour type `6` (RGBA);
 * - compression method `0`;
 * - filter method `0`;
 * - interlace method `0`.
 *
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns Complete `IHDR` PNG chunk bytes.
 */
export function buildIHDR(width: number, height: number): Uint8Array {
  const buf = new ArrayBuffer(13);
  const data = new Uint8Array(buf) as Uint8Array;
  const view = new DataView(buf);

  view.setUint32(0, width);
  view.setUint32(4, height);

  data[8] = 8;
  data[9] = 6;
  data[10] = 0;
  data[11] = 0;
  data[12] = 0;

  return buildChunk("IHDR", data);
}

/**
 * Builds a complete PNG chunk from its four-character type and payload.
 *
 * The returned chunk contains the PNG chunk length, chunk type, chunk data,
 * and CRC-32 checksum.
 *
 * @param type - Four-character PNG chunk type.
 * @param data - Chunk payload bytes.
 * @returns Complete PNG chunk bytes.
 */
export function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type) as Uint8Array;
  const length = data.byteLength;
  const buf = new ArrayBuffer(12 + length);
  const chunk = new Uint8Array(buf) as Uint8Array;
  const view = new DataView(buf);

  view.setUint32(0, length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);

  const crcInput = new Uint8Array(new ArrayBuffer(4 + length)) as Uint8Array;
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);

  view.setUint32(8 + length, crc32(crcInput));

  return chunk;
}

/**
 * Compresses scanline data using the browser's raw DEFLATE implementation.
 *
 * The returned bytes contain the raw DEFLATE stream without a zlib header or
 * Adler-32 trailer. {@link wrapZlib} adds those components to produce the
 * zlib stream required by PNG.
 *
 * @param input - Uncompressed PNG scanline data.
 * @returns The raw DEFLATE-compressed data.
 */
export async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  (async () => {
    await writer.write(input as BufferSource);
    await writer.close();
  })();

  const chunks: Uint8Array[] = [];

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }

  return concatBuffers(chunks);
}

/**
 * Wraps raw DEFLATE-compressed data in a zlib stream suitable for PNG `IDAT`
 * data.
 *
 * The wrapper adds the zlib header and an Adler-32 checksum calculated from
 * the original uncompressed scanline data.
 *
 * @param compressed - Raw DEFLATE-compressed bytes.
 * @param original - Original uncompressed bytes used to calculate Adler-32.
 * @returns A complete zlib-wrapped DEFLATE stream.
 */
export function wrapZlib(
  compressed: Uint8Array,
  original: Uint8Array,
): Uint8Array {
  const buf = new ArrayBuffer(2 + compressed.byteLength + 4);
  const out = new Uint8Array(buf) as Uint8Array;
  const view = new DataView(buf);

  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(compressed, 2);

  view.setUint32(2 + compressed.byteLength, adler32(original));

  return out;
}
