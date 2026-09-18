import { describe, expect, it } from "vitest";
import { deflateRawSync, inflateRawSync, inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { gunzipSync } from "fflate";

import { MajikBytes } from "../src/core/majik-bytes";
import { MajikBytesError } from "../src/core/errors";

import {
  CURRENT_VERSION,
  HASH_BYTE_LENGTH,
  PREFIX_BASE_LENGTH,
  TAG_TO_TYPE,
  TYPE_TAG,
} from "../src/core/constants";

import {
  assertDefined,
  assertNonEmpty,
  assertNumber,
  assertPlainObject,
  assertString,
  base64ToUint8,
  concatBuffers,
  decodePrefix,
  encodePrefix,
  toConcreteUint8Array,
  uint8ToBase64,
  uint8ToHex,
} from "../src/core/utils";

import { adler32, crc32, readRGB, writeRGB } from "../src/core/png/utils";

import {
  buildChunk,
  buildIHDR,
  deflateRaw,
  encodePNG,
  wrapZlib,
} from "../src/core/png/encoder";
import { decodePNGToRGBA, verifyPNGFooterAndHash } from "../src/core/png";
import { readBlobAsText } from "../src/core/blob";
import {
  constantTimeEqual,
  constantTimeEqualStrings,
} from "../src/core/comparison";
import { fileURLToPath } from "node:url";

// ─────────────────────────────────────────────────────────────────────────────
// Test-runtime compatibility
// ─────────────────────────────────────────────────────────────────────────────

const g = globalThis as typeof globalThis & {
  File?: typeof File;
  FileReader?: typeof FileReader;
  CompressionStream?: typeof CompressionStream;
};

function installFilePolyfill(): void {
  if (typeof g.File !== "undefined") return;

  class TestFile extends Blob {
    readonly name: string;
    readonly lastModified: number;

    constructor(
      parts: BlobPart[] = [],
      name = "file",
      options: FilePropertyBag = {},
    ) {
      super(parts, options);
      this.name = name;
      this.lastModified = Date.now();
    }
  }

  g.File = TestFile as typeof File;
}

function installFileReaderPolyfill(): void {
  if (typeof g.FileReader !== "undefined") return;

  class TestFileReader {
    result: string | ArrayBuffer | null = null;
    onload: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;

    readAsText(blob: Blob): void {
      void blob
        .text()
        .then((text) => {
          this.result = text;
          this.onload?.();
        })
        .catch((error) => {
          this.onerror?.(error);
        });
    }
  }

  g.FileReader = TestFileReader as unknown as typeof FileReader;
}

/**
 * Some Node/Vitest versions expose CompressionStream but do not support
 * "deflate-raw". Keep the native implementation when it does, otherwise
 * provide a small standards-shaped polyfill backed by node:zlib.
 */
function installCompressionStreamPolyfill(): void {
  let needsPolyfill = typeof g.CompressionStream !== "function";

  if (!needsPolyfill) {
    try {
      // eslint-disable-next-line no-new
      new g.CompressionStream!("deflate-raw");
    } catch {
      needsPolyfill = true;
    }
  }

  if (!needsPolyfill) return;

  class TestCompressionStream {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;

    constructor(format: string) {
      if (format !== "deflate-raw") {
        throw new Error(`Unsupported CompressionStream format: ${format}`);
      }

      const chunks: Uint8Array[] = [];

      const transform = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk) {
          chunks.push(new Uint8Array(chunk));
        },

        flush(controller) {
          const input = new Uint8Array(
            chunks.reduce((length, chunk) => length + chunk.byteLength, 0),
          );

          let offset = 0;

          for (const chunk of chunks) {
            input.set(chunk, offset);
            offset += chunk.byteLength;
          }

          const compressed = deflateRawSync(input);

          controller.enqueue(
            new Uint8Array(
              compressed.buffer,
              compressed.byteOffset,
              compressed.byteLength,
            ),
          );
        },
      });

      this.readable = transform.readable;
      this.writable = transform.writable;
    }
  }

  g.CompressionStream =
    TestCompressionStream as unknown as typeof CompressionStream;
}

installFilePolyfill();
installFileReaderPolyfill();
installCompressionStreamPolyfill();

// ─────────────────────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────────────────────

async function expectMajikBytesReject(
  promise: Promise<unknown>,
  code?: string,
): Promise<void> {
  try {
    await promise;
    throw new Error("Expected promise to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(MajikBytesError);

    if (code) {
      expect((error as MajikBytesError).code).toBe(code);
    }
  }
}

function parsePNGChunks(png: Uint8Array): Array<{
  type: string;
  data: Uint8Array;
  crc: number;
}> {
  const chunks: Array<{
    type: string;
    data: Uint8Array;
    crc: number;
  }> = [];

  let offset = 8;

  while (offset + 12 <= png.byteLength) {
    const view = new DataView(
      png.buffer,
      png.byteOffset + offset,
      png.byteLength - offset,
    );

    const length = view.getUint32(0);
    const type = new TextDecoder().decode(png.subarray(offset + 4, offset + 8));

    const dataStart = offset + 8;
    const crcStart = dataStart + length;

    if (crcStart + 4 > png.byteLength) {
      break;
    }

    const data = png.slice(dataStart, crcStart);

    const crc = new DataView(
      png.buffer,
      png.byteOffset + crcStart,
      4,
    ).getUint32(0);

    chunks.push({ type, data, crc });

    offset = crcStart + 4;

    if (type === "IEND") break;
  }

  return chunks;
}

function makeRGBAFixture(
  mb: MajikBytes,
  options: {
    corruptHash?: boolean;
    corruptSentinel?: boolean;
    removeSentinel?: boolean;
    truncateHashRow?: boolean;
  } = {},
): {
  rgba: Uint8Array;
  width: number;
  height: number;
  rowBytes: number;
} {
  const payload = mb.prefixedBytes;
  const hash = sha3_512(payload);

  const { width, height } = MajikBytes._computeDimensions(payload.byteLength);

  const totalHeight = height + 2;
  const rowBytes = width * 4;

  let rgba = new Uint8Array(rowBytes * totalHeight);

  // Alpha is always opaque.
  for (let i = 3; i < rgba.byteLength; i += 4) {
    rgba[i] = 255;
  }

  // Data rows.
  writeRGB(rgba, payload, 0);

  // Sentinel row.
  const sentinelRowStart = height * rowBytes;

  rgba[sentinelRowStart] = (payload.byteLength >> 16) & 0xff;
  rgba[sentinelRowStart + 1] = (payload.byteLength >> 8) & 0xff;
  rgba[sentinelRowStart + 2] = payload.byteLength & 0xff;
  rgba[sentinelRowStart + 3] = 255;

  // Hash row.
  const hashRowStart = (height + 1) * rowBytes;
  const hashRowPixels = new Uint8Array(
    rgba.buffer,
    rgba.byteOffset + hashRowStart,
    rowBytes,
  );

  writeRGB(hashRowPixels, hash, 0);

  if (options.corruptHash) {
    rgba[hashRowStart] ^= 0xff;
  }

  if (options.corruptSentinel) {
    rgba[sentinelRowStart] ^= 0xff;
  }

  if (options.removeSentinel) {
    // Make the candidate row non-sentinel by putting RGB data into
    // a later pixel.
    rgba[sentinelRowStart + 4] = 0x01;
    rgba[sentinelRowStart + 5] = 0x02;
    rgba[sentinelRowStart + 6] = 0x03;
  }

  if (options.truncateHashRow) {
    rgba = rgba.slice(0, 2 * rowBytes + 8);
  }

  return {
    rgba,
    width,
    height: totalHeight,
    rowBytes,
  };
}

function restoreGlobal<T extends keyof typeof g>(
  key: T,
  original: (typeof g)[T] | undefined,
): void {
  if (original === undefined) {
    delete g[key];
  } else {
    g[key] = original;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Suite
// ─────────────────────────────────────────────────────────────────────────────

describe("MajikBytes SDK", () => {
  // ───────────────────────────────────────────────────────────────────────────
  // 1. Constants
  // ───────────────────────────────────────────────────────────────────────────

  describe("Constants", () => {
    it("should expose the expected fundamental constants", () => {
      expect(CURRENT_VERSION).toBeGreaterThan(0);
      expect(HASH_BYTE_LENGTH).toBe(64);
      expect(PREFIX_BASE_LENGTH).toBe(2);
    });

    it("should maintain a reversible TYPE_TAG <-> TAG_TO_TYPE mapping", () => {
      expect(TYPE_TAG.string).toBe(0x00);
      expect(TYPE_TAG.file).toBe(0x05);

      for (const [sourceType, tag] of Object.entries(TYPE_TAG)) {
        expect(TAG_TO_TYPE[tag]).toBe(sourceType);
      }

      const supportedTypes = [
        "string",
        "json",
        "uint8array",
        "arraybuffer",
        "blob",
        "file",
        "number",
        "bigint",
        "boolean",
      ];

      for (const sourceType of supportedTypes) {
        expect(TYPE_TAG).toHaveProperty(sourceType);
        expect(TAG_TO_TYPE[TYPE_TAG[sourceType as keyof typeof TYPE_TAG]]).toBe(
          sourceType,
        );
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Errors
  // ───────────────────────────────────────────────────────────────────────────

  describe("MajikBytesError", () => {
    it("should expose the expected Error contract", () => {
      const error = new MajikBytesError("Test error", "INVALID_INPUT");

      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(MajikBytesError);
      expect(error.name).toBe("MajikBytesError");
      expect(error.message).toBe("[MajikBytes] Test error");
      expect(error.code).toBe("INVALID_INPUT");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. PNG utilities
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG utilities", () => {
    describe("writeRGB / readRGB", () => {
      it("should losslessly pack RGB bytes and preserve alpha", () => {
        const source = new Uint8Array([10, 20, 30, 40, 50, 60, 70]);

        const rgba = new Uint8Array(12);

        for (let i = 3; i < rgba.byteLength; i += 4) {
          rgba[i] = 255;
        }

        writeRGB(rgba, source, 0);

        expect(rgba).toEqual(
          new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 0, 0, 255]),
        );

        expect(readRGB(rgba, 0, source.byteLength)).toEqual(source);
      });

      it("should support writing into a non-zero offset", () => {
        const rgba = new Uint8Array(16).fill(0xaa);
        const source = new Uint8Array([1, 2, 3, 4]);

        writeRGB(rgba, source, 1);

        expect(rgba.subarray(4)).toEqual(
          new Uint8Array([
            1, 2, 3, 0xaa, 4, 0, 0, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa,
          ]),
        );

        expect(readRGB(rgba, 1, source.byteLength)).toEqual(source);
      });
    });

    describe("checksums", () => {
      it("should calculate the standard Adler-32 value", () => {
        const data = new TextEncoder().encode("Wikipedia");

        expect(adler32(data)).toBe(0x11e60398);
      });

      it("should calculate the standard CRC-32 value", () => {
        const data = new TextEncoder().encode("123456789");

        expect(crc32(data)).toBe(0xcbf43926);
      });

      it("should handle empty checksum inputs", () => {
        expect(adler32(new Uint8Array())).toBe(0x00000001);

        expect(crc32(new Uint8Array())).toBe(0);
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. Core utilities
  // ───────────────────────────────────────────────────────────────────────────

  describe("Core utilities", () => {
    describe("concatBuffers", () => {
      it("should concatenate an arbitrary number of buffers", () => {
        const a = new Uint8Array([1, 2]);
        const b = new Uint8Array([3]);
        const c = new Uint8Array([4, 5]);

        expect(concatBuffers([a, b, c])).toEqual(
          new Uint8Array([1, 2, 3, 4, 5]),
        );
      });

      it("should return an empty Uint8Array for no buffers", () => {
        expect(concatBuffers([])).toEqual(new Uint8Array());
      });
    });

    describe("toConcreteUint8Array", () => {
      it("should create an exact Uint8Array from a Uint8Array", () => {
        const source = new Uint8Array([1, 2, 3]);

        const result = toConcreteUint8Array(source);

        expect(result).toBeInstanceOf(Uint8Array);
        expect(result).toEqual(source);
      });

      it("should correctly materialize a sliced view", () => {
        const backing = new Uint8Array([99, 1, 2, 3, 99]);
        const view = backing.subarray(1, 4);

        const result = toConcreteUint8Array(view);

        expect(result).toEqual(new Uint8Array([1, 2, 3]));
        expect(result.byteOffset).toBe(0);
        expect(result.byteLength).toBe(3);
      });
    });

    describe("Base64 and hex", () => {
      it("should round-trip arbitrary bytes through base64", () => {
        const source = new Uint8Array([0, 1, 2, 15, 16, 127, 128, 254, 255]);

        const encoded = uint8ToBase64(source);
        const decoded = base64ToUint8(encoded);

        expect(encoded).toBeTypeOf("string");
        expect(decoded).toEqual(source);
      });

      it("should round-trip an empty byte array", () => {
        const encoded = uint8ToBase64(new Uint8Array());

        expect(encoded).toBe("");
        expect(base64ToUint8(encoded)).toEqual(new Uint8Array());
      });

      it("should reject invalid base64", () => {
        expect(() => base64ToUint8("%%% definitely invalid %%%")).toThrow(
          MajikBytesError,
        );
      });

      it("should convert bytes to lowercase hexadecimal", () => {
        expect(uint8ToHex(new Uint8Array([0, 15, 16, 255]))).toBe("000f10ff");
      });
    });

    describe("encodePrefix / decodePrefix", () => {
      it("should encode and decode a standard payload", () => {
        const raw = new Uint8Array([10, 20, 30]);

        const prefixed = encodePrefix(raw, "string");

        expect(prefixed[0]).toBe(TYPE_TAG.string);
        expect(prefixed[1]).toBe(CURRENT_VERSION);
        expect(prefixed.subarray(PREFIX_BASE_LENGTH)).toEqual(raw);

        const decoded = decodePrefix(prefixed);

        expect(decoded.sourceType).toBe("string");
        expect(decoded.version).toBe(CURRENT_VERSION);
        expect(decoded.payloadOffset).toBe(PREFIX_BASE_LENGTH);
      });

      it("should encode and decode file metadata", () => {
        const raw = new Uint8Array([1, 2, 3]);

        const meta = {
          filename: "document.txt",
          mimetype: "text/plain",
        };

        const prefixed = encodePrefix(raw, "file", meta);

        const decoded = decodePrefix(prefixed);

        expect(decoded.sourceType).toBe("file");
        expect(decoded.version).toBe(CURRENT_VERSION);
        expect(decoded.fileMeta).toEqual(meta);
        expect(prefixed.subarray(decoded.payloadOffset)).toEqual(raw);
      });

      it("should support empty raw payloads", () => {
        const prefixed = encodePrefix(new Uint8Array(), "string");

        const decoded = decodePrefix(prefixed);

        expect(decoded.sourceType).toBe("string");
        expect(prefixed.subarray(decoded.payloadOffset)).toEqual(
          new Uint8Array(),
        );
      });

      it("should reject prefixes that are too short", () => {
        expect(() => decodePrefix(new Uint8Array([TYPE_TAG.string]))).toThrow(
          MajikBytesError,
        );
      });

      it("should reject an unknown type tag", () => {
        expect(() =>
          decodePrefix(new Uint8Array([0xff, CURRENT_VERSION, 0, 0])),
        ).toThrow(/Unknown type tag/);
      });
    });

    describe("assertions", () => {
      it("assertDefined should accept defined values", () => {
        expect(() => assertDefined(0, "value")).not.toThrow();

        expect(() => assertDefined("", "value")).not.toThrow();

        expect(() => assertDefined(false, "value")).not.toThrow();
      });

      it("assertDefined should reject null and undefined", () => {
        expect(() => assertDefined(null, "value")).toThrow(
          /value must not be null or undefined/,
        );

        expect(() => assertDefined(undefined, "value")).toThrow(
          /value must not be null or undefined/,
        );
      });

      it("assertNonEmpty should accept non-empty byte arrays", () => {
        expect(() =>
          assertNonEmpty(new Uint8Array([1]), "value"),
        ).not.toThrow();
      });

      it("assertNonEmpty should reject empty byte arrays", () => {
        expect(() => assertNonEmpty(new Uint8Array(), "value")).toThrow(
          MajikBytesError,
        );
      });

      it("assertString should validate strings", () => {
        expect(() => assertString("hello", "value")).not.toThrow();

        expect(() => assertString(123, "value")).toThrow(
          /value must be a string/,
        );
      });

      it("assertNumber should accept only finite numbers", () => {
        expect(() => assertNumber(123.45, "value")).not.toThrow();

        expect(() => assertNumber(Infinity, "value")).toThrow(
          /value must be a finite number/,
        );

        expect(() => assertNumber(NaN, "value")).toThrow(
          /value must be a finite number/,
        );

        expect(() => assertNumber("123", "value")).toThrow(
          /value must be a finite number/,
        );
      });

      it("assertPlainObject should accept plain objects", () => {
        expect(() => assertPlainObject({}, "value")).not.toThrow();

        expect(() =>
          assertPlainObject(Object.create(null), "value"),
        ).not.toThrow();
      });

      it("assertPlainObject should reject arrays", () => {
        expect(() => assertPlainObject([], "value")).toThrow(
          /value must be a plain object/,
        );
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. PNG encoder
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG encoder", () => {
    const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    it("should build a correct IHDR chunk", () => {
      const width = 320;
      const height = 240;

      const ihdr = buildIHDR(width, height);

      expect(ihdr.byteLength).toBe(25);
      expect(ihdr.subarray(4, 8)).toEqual(new TextEncoder().encode("IHDR"));

      const view = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);

      expect(view.getUint32(0)).toBe(13);
      expect(view.getUint32(8)).toBe(width);
      expect(view.getUint32(12)).toBe(height);
    });

    it("should build a valid generic PNG chunk", () => {
      const type = "IDAT";
      const data = new Uint8Array([1, 2, 3, 4]);

      const chunk = buildChunk(type, data);

      expect(chunk.byteLength).toBe(4 + 4 + data.byteLength + 4);

      const length = new DataView(chunk.buffer, chunk.byteOffset, 4).getUint32(
        0,
      );

      expect(length).toBe(data.byteLength);

      expect(new TextDecoder().decode(chunk.subarray(4, 8))).toBe(type);

      expect(chunk.subarray(8, 8 + data.byteLength)).toEqual(data);
    });

    it("should calculate a valid chunk CRC", () => {
      const typeBytes = new TextEncoder().encode("IDAT");

      const data = new Uint8Array([1, 2, 3, 4]);

      const crcInput = concatBuffers([typeBytes, data]);

      const expectedCRC = crc32(crcInput);

      const chunk = buildChunk("IDAT", data);

      const actualCRC = new DataView(
        chunk.buffer,
        chunk.byteOffset + chunk.byteLength - 4,
        4,
      ).getUint32(0);

      expect(actualCRC).toBe(expectedCRC);
    });

    it("should deflate raw data and round-trip it", async () => {
      const source = new TextEncoder().encode(
        "MajikBytes MajikBytes MajikBytes ".repeat(50),
      );

      const compressed = await deflateRaw(source);

      expect(compressed.byteLength).toBeGreaterThan(0);

      const restored = inflateRawSync(compressed);

      expect(
        new Uint8Array(
          restored.buffer,
          restored.byteOffset,
          restored.byteLength,
        ),
      ).toEqual(source);
    });

    it("should wrap raw deflate data in a valid zlib stream", async () => {
      const source = new TextEncoder().encode("zlib wrapper test");

      const raw = await deflateRaw(source);
      const wrapped = wrapZlib(raw, source);

      expect(wrapped[0]).toBe(0x78);
      expect(wrapped.byteLength).toBe(2 + raw.byteLength + 4);

      const restored = inflateSync(wrapped);

      expect(
        new Uint8Array(
          restored.buffer,
          restored.byteOffset,
          restored.byteLength,
        ),
      ).toEqual(source);
    });

    it("should encode valid PNG bytes", async () => {
      const rgba = new Uint8Array(4 * 4 * 4);

      for (let i = 3; i < rgba.byteLength; i += 4) {
        rgba[i] = 255;
      }

      const png = await encodePNG(rgba, 4, 4);

      expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);

      const chunks = parsePNGChunks(png);

      expect(chunks[0]?.type).toBe("IHDR");
      expect(chunks.some((chunk) => chunk.type === "IDAT")).toBe(true);
      expect(chunks.at(-1)?.type).toBe("IEND");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 6. MajikBytes creation / normalization
  // ───────────────────────────────────────────────────────────────────────────

  describe("MajikBytes creation and normalization", () => {
    it("should create from a string", async () => {
      const value = "Hello, 世界 👋";

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("string");
      expect(mb.version).toBe(CURRENT_VERSION);
      expect(mb.isString()).toBe(true);
      expect(mb.byteLength).toBe(new TextEncoder().encode(value).byteLength);
      expect(mb.toString()).toBe(value);
    });

    it("should create from JSON objects", async () => {
      const value = {
        message: "hello",
        count: 42,
        nested: {
          ok: true,
        },
        array: [1, 2, 3],
      };

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("json");
      expect(mb.isJSON()).toBe(true);
      expect(mb.toJSONValue()).toEqual(value);
    });

    it("should create from JSON arrays", async () => {
      const value = ["a", 1, true, null, { nested: "value" }];

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("json");
      expect(mb.toJSONValue()).toEqual(value);
    });

    it("should create from Uint8Array", async () => {
      const value = new Uint8Array([0, 1, 127, 128, 255]);

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("uint8array");
      expect(mb.isUint8Array()).toBe(true);
      expect(mb.toUint8Array()).toEqual(value);
    });

    it("should create from ArrayBuffer", async () => {
      const original = new Uint8Array([10, 20, 30]);

      const mb = await MajikBytes.create(original.buffer);

      expect(mb.sourceType).toBe("arraybuffer");
      expect(mb.isArrayBuffer()).toBe(true);
      expect(new Uint8Array(mb.toArrayBuffer())).toEqual(original);
    });

    it("should normalize other ArrayBuffer views as arraybuffer", async () => {
      const backing = new Uint8Array([99, 1, 2, 3, 4, 99]);

      const view = new DataView(backing.buffer, 1, 4);

      const mb = await MajikBytes.create(view);

      expect(mb.sourceType).toBe("arraybuffer");
      expect(mb.isArrayBuffer()).toBe(true);

      expect(new Uint8Array(mb.toArrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3, 4]),
      );
    });

    it("should create from Uint16Array views without including surrounding bytes", async () => {
      const value = new Uint16Array([0x1234, 0xabcd]);

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("arraybuffer");
      expect(mb.byteLength).toBe(value.byteLength);

      expect(new Uint8Array(mb.toArrayBuffer())).toEqual(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    });

    it("should create from Blob", async () => {
      const blob = new Blob(["blob payload"], {
        type: "text/plain",
      });

      const mb = await MajikBytes.create(blob);

      expect(mb.sourceType).toBe("blob");
      expect(mb.isBlob()).toBe(true);
      expect(mb.fileMeta).toEqual({
        filename: "blob",
        mimetype: "text/plain",
      });

      expect(await mb.toBlob().text()).toBe("blob payload");
    });

    it("should create from File and preserve metadata", async () => {
      const file = new File(["file payload"], "document.txt", {
        type: "text/plain",
      });

      const mb = await MajikBytes.create(file);

      expect(mb.sourceType).toBe("file");
      expect(mb.isFile()).toBe(true);
      expect(mb.fileMeta).toEqual({
        filename: "document.txt",
        mimetype: "text/plain",
      });

      const restored = mb.toFile();

      expect(restored.name).toBe("document.txt");
      expect(restored.type).toBe("text/plain");
      expect(await restored.text()).toBe("file payload");
    });

    it("should create from finite numbers", async () => {
      for (const value of [0, 42, -123.456, Number.MAX_SAFE_INTEGER]) {
        const mb = await MajikBytes.create(value);

        expect(mb.sourceType).toBe("number");
        expect(mb.isNumber()).toBe(true);
        expect(mb.toNumber()).toBe(value);
      }
    });

    it("should reject non-finite numbers", async () => {
      await expectMajikBytesReject(
        MajikBytes.create(Infinity),
        "INVALID_INPUT",
      );

      await expectMajikBytesReject(
        MajikBytes.create(-Infinity),
        "INVALID_INPUT",
      );

      await expectMajikBytesReject(MajikBytes.create(NaN), "INVALID_INPUT");
    });

    it("should create from BigInt", async () => {
      const value = 1234567890123456789012345678901234567890n;

      const mb = await MajikBytes.create(value);

      expect(mb.sourceType).toBe("bigint");
      expect(mb.isBigInt()).toBe(true);
      expect(mb.toBigInt()).toBe(value);
    });

    it("should create from booleans", async () => {
      const trueMb = await MajikBytes.create(true);

      const falseMb = await MajikBytes.create(false);

      expect(trueMb.sourceType).toBe("boolean");
      expect(falseMb.sourceType).toBe("boolean");

      expect(trueMb.toBoolean()).toBe(true);
      expect(falseMb.toBoolean()).toBe(false);
    });

    it("should reject undefined and null", async () => {
      await expectMajikBytesReject(MajikBytes.create(undefined), undefined);

      await expectMajikBytesReject(MajikBytes.create(null), undefined);
    });

    it("should reject unsupported primitive types", async () => {
      await expectMajikBytesReject(
        MajikBytes.create(Symbol("unsupported")),
        "INVALID_INPUT",
      );

      await expectMajikBytesReject(
        MajikBytes.create((() => "unsupported") as unknown),
        "INVALID_INPUT",
      );
    });

    it("should reject circular JSON values", async () => {
      const circular: Record<string, unknown> = {};

      circular.self = circular;

      await expectMajikBytesReject(
        MajikBytes.create(circular),
        "INVALID_INPUT",
      );
    });

    it("should allow empty logical payloads when the prefix remains non-empty", async () => {
      const emptyString = await MajikBytes.create("");

      const emptyBytes = await MajikBytes.create(new Uint8Array());

      expect(emptyString.byteLength).toBe(0);
      expect(emptyString.prefixedByteLength).toBeGreaterThan(0);

      expect(emptyBytes.byteLength).toBe(0);
      expect(emptyBytes.prefixedByteLength).toBeGreaterThan(0);

      expect(emptyString.toString()).toBe("");
      expect(emptyBytes.toUint8Array()).toEqual(new Uint8Array());
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Accessors and type guards
  // ───────────────────────────────────────────────────────────────────────────

  describe("MajikBytes accessors and type guards", () => {
    it("should expose raw and prefixed lengths", async () => {
      const mb = await MajikBytes.create("hello");

      expect(mb.byteLength).toBe(5);

      expect(mb.prefixedByteLength).toBe(mb.prefixedBytes.byteLength);

      expect(mb.prefixedByteLength).toBeGreaterThan(mb.byteLength);
    });

    it("should return defensive copies from bytes", async () => {
      const mb = await MajikBytes.create("hello");

      const first = mb.bytes;
      first[0] ^= 0xff;

      expect(mb.toString()).toBe("hello");
    });

    it("should return defensive copies from prefixedBytes", async () => {
      const mb = await MajikBytes.create("hello");

      const original = mb.prefixedBytes;

      const copy = mb.prefixedBytes;
      copy[0] ^= 0xff;

      expect(mb.prefixedBytes).toEqual(original);
    });

    it("should report exactly one matching type guard", async () => {
      const instances = [
        await MajikBytes.create("string"),
        await MajikBytes.create({ value: 1 }),
        await MajikBytes.create(new Uint8Array([1])),
        await MajikBytes.create(new Uint8Array([1]).buffer),
        await MajikBytes.create(new Blob(["blob"])),
        await MajikBytes.create(new File(["file"], "a.txt")),
        await MajikBytes.create(42),
        await MajikBytes.create(42n),
        await MajikBytes.create(true),
      ];

      const guards = [
        "isString",
        "isJSON",
        "isUint8Array",
        "isArrayBuffer",
        "isBlob",
        "isFile",
        "isNumber",
        "isBigInt",
        "isBoolean",
      ] as const;

      for (const mb of instances) {
        const matches = guards.filter((guard) => mb[guard]());

        expect(matches).toHaveLength(1);

        expect(matches[0]).toBe(
          guards.find((g) => g.toLowerCase() === `is${mb.sourceType}`),
        );
      }
    });

    it("should return false for unrelated type guards", async () => {
      const mb = await MajikBytes.create("hello");

      expect(mb.isString()).toBe(true);

      expect(mb.isJSON()).toBe(false);
      expect(mb.isUint8Array()).toBe(false);
      expect(mb.isArrayBuffer()).toBe(false);
      expect(mb.isBlob()).toBe(false);
      expect(mb.isFile()).toBe(false);
      expect(mb.isNumber()).toBe(false);
      expect(mb.isBigInt()).toBe(false);
      expect(mb.isBoolean()).toBe(false);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Transformers
  // ───────────────────────────────────────────────────────────────────────────

  describe("MajikBytes transformers", () => {
    it("should restore strings through both string APIs", async () => {
      const mb = await MajikBytes.create("hello");

      expect(mb.toString()).toBe("hello");
      expect(mb.toStringValue()).toBe("hello");
      expect(await mb.restore()).toBe("hello");
    });

    it("should restore JSON", async () => {
      const value = {
        hello: "world",
        count: 42,
      };

      const mb = await MajikBytes.create(value);

      expect(mb.toJSONValue()).toEqual(value);
      expect(await mb.restore()).toEqual(value);
    });

    it("should restore Uint8Array", async () => {
      const value = new Uint8Array([1, 2, 3, 255]);

      const mb = await MajikBytes.create(value);

      expect(mb.toUint8Array()).toEqual(value);

      const restored = await mb.restore();

      expect(restored).toEqual(value);
    });

    it("should restore ArrayBuffer", async () => {
      const value = new Uint8Array([10, 20, 30]);

      const mb = await MajikBytes.create(value.buffer);

      const restored = mb.toArrayBuffer();

      expect(new Uint8Array(restored)).toEqual(value);

      const automatic = await mb.restore();

      expect(new Uint8Array(automatic as ArrayBuffer)).toEqual(value);
    });

    it("should restore Blob", async () => {
      const mb = await MajikBytes.create(
        new Blob(["hello"], {
          type: "text/plain",
        }),
      );

      const blob = mb.toBlob();

      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe("application/octet-stream");
      expect(await blob.text()).toBe("hello");

      const restored = await mb.restore();

      expect(restored).toBeInstanceOf(Blob);
      expect(await (restored as Blob).text()).toBe("hello");
    });

    it("should restore File and preserve filename/mimetype", async () => {
      const source = new File(["hello file"], "hello.txt", {
        type: "text/plain",
      });

      const mb = await MajikBytes.create(source);

      const restored = mb.toFile();

      expect(restored).toBeInstanceOf(File);
      expect(restored.name).toBe("hello.txt");
      expect(restored.type).toBe("text/plain");
      expect(await restored.text()).toBe("hello file");

      const automatic = await mb.restore();

      expect(automatic).toBeInstanceOf(File);
      expect((automatic as File).name).toBe("hello.txt");
    });

    it("should restore numbers", async () => {
      const mb = await MajikBytes.create(-123.45);

      expect(mb.toNumber()).toBe(-123.45);
      expect(await mb.restore()).toBe(-123.45);
    });

    it("should restore BigInts", async () => {
      const value = 999999999999999999999999999999n;

      const mb = await MajikBytes.create(value);

      expect(mb.toBigInt()).toBe(value);
      expect(await mb.restore()).toBe(value);
    });

    it("should restore booleans", async () => {
      const trueMb = await MajikBytes.create(true);

      const falseMb = await MajikBytes.create(false);

      expect(trueMb.toBoolean()).toBe(true);
      expect(falseMb.toBoolean()).toBe(false);

      expect(await trueMb.restore()).toBe(true);
      expect(await falseMb.restore()).toBe(false);
    });

    it("should reject transformer calls against the wrong source type", async () => {
      const mb = await MajikBytes.create("hello");

      expect(() => mb.toJSONValue()).toThrow(
        /source type is "string", expected "json"/,
      );

      expect(() => mb.toUint8Array()).toThrow(
        /source type is "string", expected "uint8array"/,
      );

      expect(() => mb.toArrayBuffer()).toThrow(
        /source type is "string", expected "arraybuffer"/,
      );

      expect(() => mb.toBlob()).toThrow(
        /source type is "string", expected "blob"/,
      );

      expect(() => mb.toFile()).toThrow(
        /source type is "string", expected "file"/,
      );

      expect(() => mb.toNumber()).toThrow(
        /source type is "string", expected "number"/,
      );

      expect(() => mb.toBigInt()).toThrow(
        /source type is "string", expected "bigint"/,
      );

      expect(() => mb.toBoolean()).toThrow(
        /source type is "string", expected "boolean"/,
      );

      expect(() => mb.toNumber()).toThrow(MajikBytesError);

      expect(() => mb.toNumber()).toThrow(/source type is "string"/);
    });

    it("should reject corrupted JSON payloads in toJSONValue", async () => {
      const corrupt = encodePrefix(
        new TextEncoder().encode("this is not valid JSON"),
        "json",
      );

      const mb = MajikBytes.fromJSON({
        data: uint8ToBase64(corrupt),
        length: corrupt.byteLength,
      });

      expect(() => mb.toJSONValue()).toThrow(MajikBytesError);

      expect(() => mb.toJSONValue()).toThrow(/failed to parse JSON/);
    });

    it("should reject corrupted numeric payloads in toNumber", () => {
      const corrupt = encodePrefix(
        new TextEncoder().encode("not-a-number"),
        "number",
      );

      const mb = MajikBytes.fromJSON({
        data: uint8ToBase64(corrupt),
        length: corrupt.byteLength,
      });

      expect(() => mb.toNumber()).toThrow(/not a finite number/);
    });

    it("should reject corrupted BigInt payloads in toBigInt", () => {
      const corrupt = encodePrefix(
        new TextEncoder().encode("not-a-bigint"),
        "bigint",
      );

      const mb = MajikBytes.fromJSON({
        data: uint8ToBase64(corrupt),
        length: corrupt.byteLength,
      });

      expect(() => mb.toBigInt()).toThrow(MajikBytesError);

      expect(() => mb.toBigInt()).toThrow(/toBigInt/);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 9. JSON serialization
  // ───────────────────────────────────────────────────────────────────────────

  describe("JSON serialization", () => {
    it("should serialize and parse a MajikBytesJSON object losslessly", async () => {
      const source = {
        message: "hello",
        nested: {
          count: 123,
        },
      };

      const mb = await MajikBytes.create(source);

      const serialized = mb.toJSON();

      expect(serialized).toEqual({
        data: uint8ToBase64(mb.prefixedBytes),
        length: mb.prefixedByteLength,
      });

      const restored = MajikBytes.fromJSON(serialized);

      expect(restored.sourceType).toBe("json");
      expect(restored.version).toBe(CURRENT_VERSION);
      expect(restored.toJSONValue()).toEqual(source);
      expect(restored.prefixedBytes).toEqual(mb.prefixedBytes);
    });

    it("should preserve file metadata through JSON serialization", async () => {
      const source = new File(["hello"], "report.txt", {
        type: "text/plain",
      });

      const mb = await MajikBytes.create(source);

      const restored = MajikBytes.fromJSON(mb.toJSON());

      expect(restored.sourceType).toBe("file");
      expect(restored.fileMeta).toEqual({
        filename: "report.txt",
        mimetype: "text/plain",
      });

      const file = restored.toFile();

      expect(file.name).toBe("report.txt");
      expect(file.type).toBe("text/plain");
      expect(await file.text()).toBe("hello");
    });

    it("should reject non-objects", () => {
      expect(() => MajikBytes.fromJSON(null)).toThrow(MajikBytesError);

      expect(() => MajikBytes.fromJSON([])).toThrow(MajikBytesError);

      expect(() => MajikBytes.fromJSON("hello")).toThrow(MajikBytesError);
    });

    it("should reject missing or invalid data fields", () => {
      expect(() =>
        MajikBytes.fromJSON({
          length: 10,
        }),
      ).toThrow(MajikBytesError);

      expect(() =>
        MajikBytes.fromJSON({
          data: 123,
          length: 10,
        }),
      ).toThrow(MajikBytesError);
    });

    it("should reject missing or invalid length fields", () => {
      expect(() =>
        MajikBytes.fromJSON({
          data: "",
        }),
      ).toThrow(MajikBytesError);

      expect(() =>
        MajikBytes.fromJSON({
          data: "",
          length: "10",
        }),
      ).toThrow(MajikBytesError);
    });

    it("should reject a declared length mismatch", async () => {
      const mb = await MajikBytes.create("test");

      const json = mb.toJSON();

      expect(() =>
        MajikBytes.fromJSON({
          ...json,
          length: json.length + 1,
        }),
      ).toThrow(/fromJSON length mismatch/);
    });

    it("should reject an empty decoded prefix", () => {
      expect(() =>
        MajikBytes.fromJSON({
          data: "",
          length: 0,
        }),
      ).toThrow(MajikBytesError);
    });

    it("should reject malformed prefixes after valid base64 decoding", () => {
      const invalidPrefix = new Uint8Array([0xff, CURRENT_VERSION]);

      expect(() =>
        MajikBytes.fromJSON({
          data: uint8ToBase64(invalidPrefix),
          length: invalidPrefix.byteLength,
        }),
      ).toThrow(MajikBytesError);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 10. TXT serialization
  // ───────────────────────────────────────────────────────────────────────────

  describe("TXT serialization", () => {
    it("should generate the expected three-line TXT format", async () => {
      const mb = await MajikBytes.create("TXT round-trip");

      const blob = await mb.toTXT();

      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe("text/plain");

      const text = await blob.text();
      const lines = text.split("\n");

      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(`MAJIKBYTES:v${CURRENT_VERSION}`);
      expect(lines[1]).toBe(uint8ToBase64(mb.prefixedBytes));
      expect(lines[2]).toBe(uint8ToHex(sha3_512(mb.prefixedBytes)));
      expect(lines[2]).toMatch(/^[0-9a-f]{128}$/);
    });

    it("should round-trip strings", async () => {
      const original = "TXT start → serialize → parse → restore";

      const source = await MajikBytes.create(original);

      const txt = await source.toTXT();
      const parsed = await MajikBytes.fromTXT(txt);

      expect(parsed.sourceType).toBe("string");
      expect(parsed.byteLength).toBe(source.byteLength);
      expect(await parsed.restore()).toBe(original);
    });

    it("should round-trip files and metadata", async () => {
      const source = await MajikBytes.create(
        new File(["important contents"], "important.txt", {
          type: "text/plain",
        }),
      );

      const txt = await source.toTXT();
      const parsed = await MajikBytes.fromTXT(txt);

      expect(parsed.sourceType).toBe("file");
      expect(parsed.fileMeta).toEqual(source.fileMeta);

      const file = parsed.toFile();

      expect(file.name).toBe("important.txt");
      expect(file.type).toBe("text/plain");
      expect(await file.text()).toBe("important contents");
    });

    it("should reject files with fewer than three lines", async () => {
      const invalid = new Blob(["MAJIKBYTES:v1\nonly-one-payload-line"], {
        type: "text/plain",
      });

      await expect(MajikBytes.fromTXT(invalid)).rejects.toThrow(
        /expected 3-line structure/,
      );
    });

    it("should reject an invalid magic header", async () => {
      const invalid = new Blob(
        [
          "WRONG:v1\nYWJj\n" +
            "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ],
        { type: "text/plain" },
      );

      await expect(MajikBytes.fromTXT(invalid)).rejects.toThrow(
        /missing MAJIKBYTES header/,
      );
    });

    it("should reject a non-numeric TXT version", async () => {
      const invalid = new Blob(
        [
          "MAJIKBYTES:vnope\nYWJj\n" +
            "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        ],
        { type: "text/plain" },
      );

      await expect(MajikBytes.fromTXT(invalid)).rejects.toThrow(
        /invalid version in header/,
      );
    });

    it("should reject invalid base64 payloads", async () => {
      const invalid = new Blob(
        [`MAJIKBYTES:v${CURRENT_VERSION}\n%%%invalid%%%\n0000`],
        { type: "text/plain" },
      );

      await expect(MajikBytes.fromTXT(invalid)).rejects.toThrow(
        /invalid base-64 data/,
      );
    });

    it("should reject payloads with a corrupted SHA-3-512 digest", async () => {
      const source = await MajikBytes.create("integrity protected text");

      const txt = await source.toTXT();
      const text = await txt.text();
      const lines = text.split("\n");

      lines[2] = lines[2]!.slice(0, -1) + (lines[2]!.endsWith("0") ? "1" : "0");

      const tampered = new Blob([lines.join("\n")], { type: "text/plain" });

      await expect(MajikBytes.fromTXT(tampered)).rejects.toThrow(
        /SHA-3-512 hash mismatch/,
      );

      const result = await MajikBytes.isValidTXT(tampered);

      expect(result.isValid).toBe(false);
      expect(result.message).toMatch(/SHA-3-512 hash mismatch/);
    });

    it("should reject payload tampering even when the base64 remains valid", async () => {
      const source = await MajikBytes.create("tamper me");

      const txt = await source.toTXT();
      const text = await txt.text();
      const lines = text.split("\n");

      const payload = base64ToUint8(lines[1]!);

      payload[payload.length - 1] ^= 0xff;

      lines[1] = uint8ToBase64(payload);

      const tampered = new Blob([lines.join("\n")], { type: "text/plain" });

      await expect(MajikBytes.fromTXT(tampered)).rejects.toThrow(
        /SHA-3-512 hash mismatch/,
      );
    });

    it("should validate valid TXT files", async () => {
      const mb = await MajikBytes.create("valid txt");

      const result = await MajikBytes.isValidTXT(await mb.toTXT());

      expect(result).toEqual({
        isValid: true,
        message: "Valid MajikBytes TXT.",
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 11. PNG dimension helper
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG dimensions", () => {
    it("should reject zero and negative byte counts", () => {
      expect(() => MajikBytes._computeDimensions(0)).toThrow(
        /Cannot compute dimensions/,
      );

      expect(() => MajikBytes._computeDimensions(-1)).toThrow(
        /Cannot compute dimensions/,
      );
    });

    it("should enforce the minimum hash-safe width", () => {
      const dims = MajikBytes._computeDimensions(1);

      expect(dims.width).toBe(22);
      expect(dims.height).toBe(1);
      expect(dims.dataRows).toBe(1);
      expect(dims.dataPixels).toBe(22);
    });

    it("should calculate enough pixels for the payload", () => {
      for (const byteCount of [1, 2, 3, 4, 63, 64, 65, 1024, 4096, 100000]) {
        const dims = MajikBytes._computeDimensions(byteCount);

        const requiredPixels = Math.ceil(byteCount / 3);

        expect(dims.width).toBeGreaterThanOrEqual(22);

        expect(dims.dataPixels).toBeGreaterThanOrEqual(requiredPixels);

        expect(dims.height).toBe(Math.ceil(requiredPixels / dims.width));
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 12. PNG serialization
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG serialization", () => {
    it("should serialize to image/png", async () => {
      const mb = await MajikBytes.create("PNG payload");

      const png = await mb.toPNG();

      expect(png).toBeInstanceOf(Blob);
      expect(png.type).toBe("image/png");

      const bytes = new Uint8Array(await png.arrayBuffer());

      expect(bytes.subarray(0, 8)).toEqual(
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    });

    it("should encode dimensions matching _computeDimensions", async () => {
      const mb = await MajikBytes.create("dimension test");

      const dims = MajikBytes._computeDimensions(mb.prefixedByteLength);

      const png = await mb.toPNG();
      const bytes = new Uint8Array(await png.arrayBuffer());

      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );

      expect(view.getUint32(16)).toBe(dims.width);

      expect(view.getUint32(20)).toBe(dims.height + 2);
    });

    it("should produce IHDR, IDAT and IEND chunks", async () => {
      const mb = await MajikBytes.create(new Uint8Array([1, 2, 3, 4, 5, 6]));

      const png = await mb.toPNG();

      const bytes = new Uint8Array(await png.arrayBuffer());

      const chunks = parsePNGChunks(bytes);

      expect(chunks.map((chunk) => chunk.type)).toContain("IHDR");

      expect(chunks.map((chunk) => chunk.type)).toContain("IDAT");

      expect(chunks.at(-1)?.type).toBe("IEND");
    });

    it("should validate a valid PNG through isValidPNG", async () => {
      const mb = await MajikBytes.create("valid png");
      const pngBlob = await mb.toPNG();

      const result = await MajikBytes.isValidPNG(pngBlob);

      expect(result).toEqual({
        isValid: true,
        message: "Valid MajikBytes PNG.",
      });
    });

    it("should reject PNGs with the wrong MIME type before decoding", async () => {
      const result = await MajikBytes.isValidPNG(
        new Blob([], {
          type: "application/octet-stream",
        }),
      );

      expect(result).toEqual({
        isValid: false,
        message: "Invalid MIME type. Expected 'image/png'.",
      });
    });

    it("should reject PNGs that are too short", async () => {
      const shortRgba = new Uint8Array(4 * 22 * 2);
      for (let i = 3; i < shortRgba.byteLength; i += 4) shortRgba[i] = 255;
      const shortPng = new Blob(
        [(await encodePNG(shortRgba, 22, 2)) as BlobPart],
        {
          type: "image/png",
        },
      );

      const result = await MajikBytes.isValidPNG(shortPng);

      expect(result.isValid).toBe(false);
      expect(result.message).toMatch(/too short/);
    });

    it("should report decoder failures through isValidPNG", async () => {
      const invalidPng = new Blob([new Uint8Array([1, 2, 3, 4, 5])], {
        type: "image/png",
      });

      const result = await MajikBytes.isValidPNG(invalidPng);

      expect(result.isValid).toBe(false);
      expect(result.message).toContain("Validation failed");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 13. PNG validation helper
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG validation internals", () => {
    it("should validate a correct sentinel and hash", async () => {
      const mb = await MajikBytes.create(new Uint8Array([10, 20, 30, 40, 50]));

      const fixture = makeRGBAFixture(mb);

      const result = verifyPNGFooterAndHash(
        fixture.rgba,
        fixture.width,
        fixture.height,
      );

      expect(result).toEqual({
        isValid: true,
        message: "Valid MajikBytes PNG.",
      });
    });

    it("should reject when no sentinel row exists", async () => {
      const mb = await MajikBytes.create("missing sentinel");

      const fixture = makeRGBAFixture(mb, {
        removeSentinel: true,
      });

      const result = verifyPNGFooterAndHash(
        fixture.rgba,
        fixture.width,
        fixture.height,
      );

      expect(result).toEqual({
        isValid: false,
        message:
          "Sentinel row not found. Image was not produced by MajikBytes.",
      });
    });

    it("should reject a corrupted hash row", async () => {
      const mb = await MajikBytes.create("corrupted digest");

      const fixture = makeRGBAFixture(mb, {
        corruptHash: true,
      });

      const result = verifyPNGFooterAndHash(
        fixture.rgba,
        fixture.width,
        fixture.height,
      );

      expect(result).toEqual({
        isValid: false,
        message: "SHA-3-512 hash mismatch. Payload may be corrupt or tampered.",
      });
    });

    it("should reject a truncated hash row", async () => {
      const mb = await MajikBytes.create("truncated digest");

      const fixture = makeRGBAFixture(mb, {
        truncateHashRow: true,
      });

      const result = verifyPNGFooterAndHash(
        fixture.rgba,
        fixture.width,
        fixture.height,
      );

      expect(result).toEqual({
        isValid: false,
        message: "Hash row is truncated.",
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 14. PNG parsing / fromPNG
  // ───────────────────────────────────────────────────────────────────────────

  describe("PNG parsing", () => {
    it("should parse a valid PNG protocol fixture back into MajikBytes", async () => {
      const source = await MajikBytes.create(
        new File(["PNG round trip"], "roundtrip.txt", {
          type: "text/plain",
        }),
      );

      const png = await source.toPNG();
      const parsed = await MajikBytes.fromPNG(png);

      expect(parsed.sourceType).toBe("file");

      expect(parsed.version).toBe(CURRENT_VERSION);

      expect(parsed.fileMeta).toEqual(source.fileMeta);

      expect(parsed.prefixedBytes).toEqual(source.prefixedBytes);

      const restored = await parsed.restore();

      expect(restored).toBeInstanceOf(File);
      expect((restored as File).name).toBe("roundtrip.txt");
      expect(await (restored as File).text()).toBe("PNG round trip");
    });

    it("should reject images shorter than three rows", async () => {
      const shortRgba = new Uint8Array(4 * 22 * 2);
      for (let i = 3; i < shortRgba.byteLength; i += 4) shortRgba[i] = 255;
      const shortPng = new Blob(
        [(await encodePNG(shortRgba, 22, 2)) as BlobPart],
        {
          type: "image/png",
        },
      );

      await expect(MajikBytes.fromPNG(shortPng)).rejects.toThrow(
        /PNG is too short/,
      );
    });

    it("should reject a PNG without a sentinel row", async () => {
      const rgba = new Uint8Array(4 * 22 * 3);
      for (let i = 3; i < rgba.byteLength; i += 4) rgba[i] = 255;
      const noSentinelPng = new Blob(
        [(await encodePNG(rgba, 22, 3)) as BlobPart],
        {
          type: "image/png",
        },
      );

      await expect(MajikBytes.fromPNG(noSentinelPng)).rejects.toThrow(
        /sentinel row not found/,
      );
    });

    it("should reject a PNG whose payload hash does not match", async () => {
      const mb = await MajikBytes.create("tampered png payload");

      const fixture = makeRGBAFixture(mb, {
        corruptHash: true,
      });

      const corruptPng = new Blob(
        [
          (await encodePNG(
            fixture.rgba,
            fixture.width,
            fixture.height,
          )) as BlobPart,
        ],
        { type: "image/png" },
      );

      await expect(MajikBytes.fromPNG(corruptPng)).rejects.toThrow(
        /SHA-3-512 hash mismatch/,
      );
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 15. PNG decoder pure function
  // ───────────────────────────────────────────────────────────────────────────

  describe("decodePNGToRGBA", () => {
    it("should decode PNG blob to RGBA pixels and dimensions", async () => {
      const rgba = new Uint8Array([
        255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
      ]);

      const pngBytes = await encodePNG(rgba, 2, 2);
      const blob = new Blob([pngBytes as BlobPart], { type: "image/png" });

      const result = await decodePNGToRGBA(blob);

      expect(result.width).toBe(2);
      expect(result.height).toBe(2);
      expect(result.rgba).toEqual(rgba);
    });

    it("should reject invalid PNG blobs", async () => {
      const invalidBlob = new Blob([new Uint8Array([1, 2, 3, 4])], {
        type: "image/png",
      });

      await expect(decodePNGToRGBA(invalidBlob)).rejects.toThrow();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 16. TXT reader helper
  // ───────────────────────────────────────────────────────────────────────────

  describe("readBlobAsText", () => {
    it("should read text through FileReader", async () => {
      const blob = new Blob(["hello helper"], { type: "text/plain" });

      const result = await readBlobAsText(blob);

      expect(result).toBe("hello helper");
    });

    it("should convert FileReader failures into MajikBytesError", async () => {
      const originalFileReader = g.FileReader;

      class FailingFileReader {
        result: string | null = null;

        onload: ((event?: unknown) => void) | null = null;

        onerror: ((event?: unknown) => void) | null = null;

        readAsText(): void {
          queueMicrotask(() => {
            this.onerror?.(new Error("forced reader failure"));
          });
        }
      }

      g.FileReader = FailingFileReader as unknown as typeof FileReader;

      try {
        await expect(readBlobAsText(new Blob(["test"]))).rejects.toThrow(
          /failed to read blob/,
        );
      } finally {
        restoreGlobal("FileReader", originalFileReader);
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 17. Constant-time helpers
  // ───────────────────────────────────────────────────────────────────────────

  describe("constant-time comparison helpers", () => {
    it("should compare byte arrays correctly", () => {
      expect(
        constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])),
      ).toBe(true);

      expect(
        constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])),
      ).toBe(false);

      expect(
        constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])),
      ).toBe(false);
    });

    it("should compare digest strings correctly", () => {
      expect(constantTimeEqualStrings("abcdef", "abcdef")).toBe(true);

      expect(constantTimeEqualStrings("abcdef", "abcdeg")).toBe(false);

      expect(constantTimeEqualStrings("abcdef", "abc")).toBe(false);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 18. End-to-end lifecycle
  // ───────────────────────────────────────────────────────────────────────────

  describe("End-to-end lifecycle", () => {
    it("should preserve a string from creation through JSON → TXT → restore", async () => {
      const original =
        "Starting state → MajikBytes → serialize → parse → end state";

      const created = await MajikBytes.create(original);

      const json = created.toJSON();

      const fromJson = MajikBytes.fromJSON(json);

      expect(fromJson.prefixedBytes).toEqual(created.prefixedBytes);

      const txt = await fromJson.toTXT();

      const fromTxt = await MajikBytes.fromTXT(txt);

      const restored = await fromTxt.restore();

      expect(fromTxt.sourceType).toBe("string");
      expect(fromTxt.byteLength).toBe(created.byteLength);
      expect(restored).toBe(original);
    });

    it("should preserve binary bytes through creation → JSON → parse → restore", async () => {
      const original = new Uint8Array([0, 1, 2, 3, 127, 128, 254, 255]);

      const created = await MajikBytes.create(original);

      const json = created.toJSON();

      const parsed = MajikBytes.fromJSON(json);

      const restored = await parsed.restore();

      expect(parsed.sourceType).toBe("uint8array");

      expect(restored).toEqual(original);
    });

    it("should preserve a File through creation → TXT → parse → restore", async () => {
      const original = new File(["important file content"], "important.txt", {
        type: "text/plain",
      });

      const created = await MajikBytes.create(original);

      const txt = await created.toTXT();

      const parsed = await MajikBytes.fromTXT(txt);

      const restored = await parsed.restore();

      expect(parsed.sourceType).toBe("file");

      expect(parsed.fileMeta).toEqual({
        filename: "important.txt",
        mimetype: "text/plain",
      });

      expect(restored).toBeInstanceOf(File);

      expect((restored as File).name).toBe("important.txt");

      expect((restored as File).type).toBe("text/plain");

      expect(await (restored as File).text()).toBe("important file content");
    });

    it("should preserve a PNG protocol fixture from encode state through parse and restore", async () => {
      const original = await MajikBytes.create({
        hello: "world",
        count: 123,
        valid: true,
      });

      const png = await original.toPNG();

      expect(png.type).toBe("image/png");

      const parsed = await MajikBytes.fromPNG(png);

      expect(parsed.sourceType).toBe("json");

      expect(parsed.toJSONValue()).toEqual({
        hello: "world",
        count: 123,
        valid: true,
      });

      expect(parsed.prefixedBytes).toEqual(original.prefixedBytes);

      expect(await parsed.restore()).toEqual(await original.restore());
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 19. Regression-oriented edge cases
  // ───────────────────────────────────────────────────────────────────────────

  describe("Regression edge cases", () => {
    it("should preserve Unicode and multibyte UTF-8 strings", async () => {
      const original = "é ñ 中文 日本語 한국어 😀 🧙‍♂️";

      const mb = await MajikBytes.create(original);

      expect(mb.toString()).toBe(original);
      expect(await mb.restore()).toBe(original);
    });

    it("should preserve exact binary values including null bytes", async () => {
      const original = new Uint8Array([
        0x00, 0xff, 0x00, 0x80, 0x7f, 0x01, 0x00,
      ]);

      const mb = await MajikBytes.create(original);

      expect(mb.toUint8Array()).toEqual(original);

      const txt = await mb.toTXT();

      const parsed = await MajikBytes.fromTXT(txt);

      expect(parsed.toUint8Array()).toEqual(original);
    });

    it("should preserve very large BigInt values", async () => {
      const original = BigInt(
        "999999999999999999999999999999999999999999999999999999",
      );

      const mb = await MajikBytes.create(original);

      expect(mb.toBigInt()).toBe(original);
    });

    it("should keep source metadata independent from returned File instances", async () => {
      const source = await MajikBytes.create(
        new File(["hello"], "original.txt", {
          type: "text/plain",
        }),
      );

      const file1 = source.toFile();
      const file2 = source.toFile();

      expect(file1).not.toBe(file2);
      expect(file1.name).toBe(file2.name);
      expect(file1.type).toBe(file2.type);
      expect(await file1.text()).toBe(await file2.text());
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 20. Local sample.png Parsing
  // ───────────────────────────────────────────────────────────────────────────

  describe("Local sample.png Parsing", () => {
    it("should parse sample.png from disk and print the parsed instance", async () => {
      const __currentDir = dirname(fileURLToPath(import.meta.url));
      const FIXTURES_DIR = join(__currentDir, "fixtures");

      const fileBuffer = readFileSync(join(FIXTURES_DIR, "sample.png"));
      const pngBlob = new Blob([fileBuffer], { type: "image/png" });

      const parsed = await MajikBytes.fromPNG(pngBlob);

      // Stage 1: Store & log restored payload
      const restoredPayload = await parsed.restore();
      const base64Str = String(restoredPayload);

      try {
        // Stage 2: Convert Base64 directly to a Buffer (which is a Uint8Array)
        const compressedBytes = Buffer.from(base64Str, "base64");

        // Stage 3: Decompress the binary data
        const decompressedBytes = gunzipSync(compressedBytes);

        // Stage 4: Decode decompressed bytes to string and parse JSON
        const jsonStr = new TextDecoder().decode(decompressedBytes);
        const data = JSON.parse(jsonStr);

        console.log("Decoded Sample Data:", data);
      } catch (error) {
        console.error("Failed to decode and parse contact card:", error);
      }

      expect(parsed).toBeInstanceOf(MajikBytes);
    });
  });
});
