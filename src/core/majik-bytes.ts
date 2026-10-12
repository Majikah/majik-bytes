import { sha3_512 } from "@noble/hashes/sha3.js";
import {
  FileMeta,
  MajikBytesJSON,
  MajikBytesSourceType,
  MajikBytesValidationResult,
  PNGDimensions,
  PrefixedPayload,
} from "./types.js";
import {
  assertDefined,
  assertNonEmpty,
  assertNumber,
  assertPlainObject,
  assertString,
  base64ToUint8,
  decodePrefix,
  encodePrefix,
  toConcreteUint8Array,
  uint8ToBase64,
  uint8ToHex,
} from "./utils.js";
import { MajikBytesError } from "./errors.js";
import { CURRENT_VERSION, HASH_BYTE_LENGTH } from "./constants.js";
import { readRGB, writeRGB } from "./png/utils.js";
import { encodePNG } from "./png/encoder.js";
import { readBlobAsText } from "./blob.js";
import {
  computeDimensions,
  decodePNGToRGBA,
  verifyPNGFooterAndHash,
} from "./png/index.js";
import { constantTimeEqual, constantTimeEqualStrings } from "./comparison.js";

/**
 * Provides lossless conversion between JavaScript values, raw bytes, and
 * MajikBytes serialisation formats.
 *
 * Values are normalised into a versioned prefixed byte representation that
 * preserves the original source type and, where applicable, file metadata.
 *
 * Supported source types:
 * - `string`
 * - `json`
 * - `uint8array`
 * - `arraybuffer`
 * - `blob`
 * - `file`
 * - `number`
 * - `bigint`
 * - `boolean`
 *
 * Supported serialisation formats:
 * - PNG
 * - TXT
 * - JSON
 *
 * PNG serialisation stores the prefixed payload in RGB channels, uses an
 * opaque alpha channel, and appends metadata required to recover the original
 * payload length and verify its SHA-3-512 digest.
 *
 * @example
 * ```ts
 * const value = await MajikBytes.create("hello");
 *
 * const png = await value.toPNG();
 * const restored = await MajikBytes.fromPNG(png);
 *
 * console.log(restored.toString());
 * // "hello"
 * ```
 */
export class MajikBytes {
  /**
   * Complete versioned payload including its source-type prefix and metadata.
   *
   * This buffer is the canonical internal representation used by all
   * serialisation methods.
   */
  private readonly _prefixed: Uint8Array;

  /**
   * Identifies the original JavaScript value type stored by this instance.
   */
  readonly sourceType: MajikBytesSourceType;

  /**
   * Version of the prefix format used by this instance.
   */
  readonly version: number;

  /**
   * Metadata associated with Blob and File sources.
   *
   * This property is undefined for source types that do not carry file
   * metadata.
   */
  readonly fileMeta?: FileMeta;

  /**
   * Creates a MajikBytes instance from an already-prefixed payload.
   *
   * @param prefixed - Complete prefixed payload.
   * @param sourceType - Original source type encoded in the payload.
   * @param version - Prefix format version.
   * @param fileMeta - Optional metadata associated with file-based sources.
   * @throws {MajikBytesError} If the prefixed payload is empty.
   */
  private constructor(
    prefixed: Uint8Array,
    sourceType: MajikBytesSourceType,
    version: number,
    fileMeta?: FileMeta,
  ) {
    assertNonEmpty(prefixed, "MajikBytes constructor");
    this._prefixed = toConcreteUint8Array(prefixed);
    this.sourceType = sourceType;
    this.version = version;
    this.fileMeta = fileMeta;
  }

  /**
   * Returns a defensive copy of the original un-prefixed payload.
   *
   * @returns The raw payload bytes.
   */
  get bytes(): Uint8Array {
    const { payloadOffset } = decodePrefix(this._prefixed);
    const raw = this._prefixed.subarray(payloadOffset);
    return toConcreteUint8Array(raw);
  }

  /**
   * Returns a defensive copy of the complete versioned and prefixed payload.
   *
   * @returns The full prefixed payload bytes.
   */
  get prefixedBytes(): Uint8Array {
    return toConcreteUint8Array(this._prefixed);
  }

  /**
   * Returns the byte length of the original un-prefixed payload.
   *
   * @returns Number of payload bytes.
   */
  get byteLength(): number {
    return this.bytes.byteLength;
  }

  /**
   * Returns the byte length of the complete prefixed payload.
   *
   * @returns Number of prefixed payload bytes.
   */
  get prefixedByteLength(): number {
    return this._prefixed.byteLength;
  }

  /**
   * Determines whether the original source type was a string.
   *
   * @returns `true` when this instance contains a string value.
   */
  isString(): this is MajikBytes & { sourceType: "string" } {
    return this.sourceType === "string";
  }

  /**
   * Determines whether the original source type was a JSON value.
   *
   * @returns `true` when this instance contains a JSON value.
   */
  isJSON(): this is MajikBytes & { sourceType: "json" } {
    return this.sourceType === "json";
  }

  /**
   * Determines whether the original source type was a Uint8Array.
   *
   * @returns `true` when this instance contains a Uint8Array.
   */
  isUint8Array(): this is MajikBytes & { sourceType: "uint8array" } {
    return this.sourceType === "uint8array";
  }

  /**
   * Determines whether the original source type was an ArrayBuffer.
   *
   * @returns `true` when this instance contains an ArrayBuffer.
   */
  isArrayBuffer(): this is MajikBytes & { sourceType: "arraybuffer" } {
    return this.sourceType === "arraybuffer";
  }

  /**
   * Determines whether the original source type was a Blob.
   *
   * @returns `true` when this instance contains a Blob.
   */
  isBlob(): this is MajikBytes & { sourceType: "blob" } {
    return this.sourceType === "blob";
  }

  /**
   * Determines whether the original source type was a File.
   *
   * @returns `true` when this instance contains a File.
   */
  isFile(): this is MajikBytes & { sourceType: "file" } {
    return this.sourceType === "file";
  }

  /**
   * Determines whether the original source type was a number.
   *
   * @returns `true` when this instance contains a number.
   */
  isNumber(): this is MajikBytes & { sourceType: "number" } {
    return this.sourceType === "number";
  }

  /**
   * Determines whether the original source type was a bigint.
   *
   * @returns `true` when this instance contains a bigint.
   */
  isBigInt(): this is MajikBytes & { sourceType: "bigint" } {
    return this.sourceType === "bigint";
  }

  /**
   * Determines whether the original source type was a boolean.
   *
   * @returns `true` when this instance contains a boolean.
   */
  isBoolean(): this is MajikBytes & { sourceType: "boolean" } {
    return this.sourceType === "boolean";
  }

  /**
   * Restores the original value as a string.
   *
   * @returns The original string value.
   * @throws {MajikBytesError} If the stored source type is not `string`.
   */
  toString(): string {
    this._assertType("string", "toString");
    return new TextDecoder().decode(this.bytes);
  }

  /**
   * Alias for {@link toString}.
   *
   * @returns The original string value.
   * @throws {MajikBytesError} If the stored source type is not `string`.
   */
  toStringValue(): string {
    return this.toString();
  }

  /**
   * Serialises the complete prefixed payload into the MajikBytes JSON format.
   *
   * @returns An object containing the base64-encoded payload and its byte length.
   */
  toJSON(): MajikBytesJSON {
    return {
      data: uint8ToBase64(this._prefixed),
      length: this._prefixed.byteLength,
    };
  }

  /**
   * Restores the original JSON-serialisable value.
   *
   * @template T Expected restored value type.
   * @returns The parsed JSON value.
   * @throws {MajikBytesError} If the stored source type is not `json` or the
   * stored JSON cannot be parsed.
   */
  toJSONValue<T = unknown>(): T {
    this._assertType("json", "toJSONValue");
    const text = new TextDecoder().decode(this.bytes);
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new MajikBytesError(
        `toJSONValue: failed to parse JSON — ${(err as Error).message}`,
        "CORRUPT_DATA",
      );
    }
  }

  /**
   * Restores the original value as a Uint8Array.
   *
   * @returns The original byte sequence.
   * @throws {MajikBytesError} If the stored source type is not `uint8array`.
   */
  toUint8Array(): Uint8Array {
    this._assertType("uint8array", "toUint8Array");
    return this.bytes;
  }

  /**
   * Restores the original value as an ArrayBuffer.
   *
   * @returns The original byte sequence as an ArrayBuffer.
   * @throws {MajikBytesError} If the stored source type is not `arraybuffer`.
   */
  toArrayBuffer(): ArrayBuffer {
    this._assertType("arraybuffer", "toArrayBuffer");
    return this.bytes.buffer as ArrayBuffer;
  }

  /**
   * Restores the original value as a generic binary Blob.
   *
   * @returns A Blob containing the original bytes.
   * @throws {MajikBytesError} If the stored source type is not `blob`.
   */
  toBlob(): Blob {
    this._assertType("blob", "toBlob");
    return new Blob([this.bytes as BlobPart], {
      type: "application/octet-stream",
    });
  }

  /**
   * Restores the original value as a File.
   *
   * The original filename and MIME type are restored when file metadata is
   * available.
   *
   * @returns A File containing the original bytes and metadata.
   * @throws {MajikBytesError} If the stored source type is not `file`.
   */
  toFile(): File {
    this._assertType("file", "toFile");
    const filename = this.fileMeta?.filename ?? "blob";
    const mimetype = this.fileMeta?.mimetype ?? "application/octet-stream";
    return new File([this.bytes as BlobPart], filename, { type: mimetype });
  }

  /**
   * Restores the original value as a finite number.
   *
   * @returns The original number value.
   * @throws {MajikBytesError} If the stored source type is not `number` or the
   * stored value is not a finite number.
   */
  toNumber(): number {
    this._assertType("number", "toNumber");
    const n = Number(new TextDecoder().decode(this.bytes));
    if (!Number.isFinite(n)) {
      throw new MajikBytesError(
        "toNumber: stored value is not a finite number",
        "CORRUPT_DATA",
      );
    }
    return n;
  }

  /**
   * Restores the original value as a bigint.
   *
   * @returns The original bigint value.
   * @throws {MajikBytesError} If the stored source type is not `bigint` or the
   * stored value cannot be parsed as a bigint.
   */
  toBigInt(): bigint {
    this._assertType("bigint", "toBigInt");
    try {
      return BigInt(new TextDecoder().decode(this.bytes));
    } catch (err) {
      throw new MajikBytesError(
        `toBigInt: ${(err as Error).message}`,
        "CORRUPT_DATA",
      );
    }
  }

  /**
   * Restores the original value as a boolean.
   *
   * @returns The original boolean value.
   * @throws {MajikBytesError} If the stored source type is not `boolean`.
   */
  toBoolean(): boolean {
    this._assertType("boolean", "toBoolean");
    return new TextDecoder().decode(this.bytes) === "true";
  }

  /**
   * Restores the original value without requiring the caller to know its type.
   *
   * Use the {@link isString}, {@link isJSON}, {@link isUint8Array},
   * {@link isArrayBuffer}, {@link isBlob}, {@link isFile}, {@link isNumber},
   * {@link isBigInt}, and {@link isBoolean} guards to narrow the result.
   *
   * @returns The restored original value.
   */
  async restore(): Promise<unknown> {
    switch (this.sourceType) {
      case "string":
        return this.toStringValue();
      case "json":
        return this.toJSONValue();
      case "uint8array":
        return this.toUint8Array();
      case "arraybuffer":
        return this.toArrayBuffer();
      case "blob":
        return this.toBlob();
      case "file":
        return this.toFile();
      case "number":
        return this.toNumber();
      case "bigint":
        return this.toBigInt();
      case "boolean":
        return this.toBoolean();
    }
  }

  /**
   * Creates a MajikBytes instance from a supported input value.
   *
   * @param input - Value to normalise and store.
   * @returns A new MajikBytes instance.
   * @throws {MajikBytesError} If the input is unsupported or cannot be
   * serialised.
   */
  static async create(input: unknown): Promise<MajikBytes> {
    assertDefined(input, "MajikBytes.create input");
    const { prefixed, sourceType, fileMeta } =
      await MajikBytes._normalise(input);
    assertNonEmpty(prefixed, "MajikBytes.create – prefixed bytes");
    return new MajikBytes(prefixed, sourceType, CURRENT_VERSION, fileMeta);
  }

  /**
   * Restores a MajikBytes instance from its JSON representation.
   *
   * @param json - JSON-compatible MajikBytes representation.
   * @returns A restored MajikBytes instance.
   * @throws {MajikBytesError} If the structure, length, or encoded payload is
   * invalid.
   */
  static fromJSON(json: unknown): MajikBytes {
    assertPlainObject(json, "MajikBytes.fromJSON");
    const obj = json as Record<string, unknown>;

    assertString(obj["data"], "MajikBytesJSON.data");
    assertNumber(obj["length"], "MajikBytesJSON.length");

    const prefixed = base64ToUint8(obj["data"] as string);

    if (prefixed.byteLength !== (obj["length"] as number)) {
      throw new MajikBytesError(
        `fromJSON length mismatch: declared ${obj["length"]}, decoded ${prefixed.byteLength}`,
        "CORRUPT_DATA",
      );
    }

    assertNonEmpty(prefixed, "MajikBytes.fromJSON – decoded bytes");
    const { sourceType, version, fileMeta } = decodePrefix(prefixed);
    return new MajikBytes(prefixed, sourceType, version, fileMeta);
  }

  /**
   * Encodes the prefixed payload as a lossless PNG image.
   *
   * The payload is packed into RGB channels with an opaque alpha channel.
   * Additional rows store the payload length and a SHA-3-512 integrity digest.
   *
   * @returns A PNG Blob containing the encoded payload.
   * @throws {MajikBytesError} If PNG encoding fails.
   */
  async toPNG(): Promise<Blob> {
    const payload = this._prefixed;
    const hash = sha3_512(payload);
    const { width, height } = MajikBytes._computeDimensions(payload.byteLength);

    const totalHeight = height + 2;
    const rowBytes = width * 4;

    const rgbaBuf = new ArrayBuffer(width * totalHeight * 4);
    const rgba = new Uint8Array(rgbaBuf) as Uint8Array;

    for (let i = 3; i < rgba.byteLength; i += 4) rgba[i] = 255;

    writeRGB(rgba, payload, 0);

    const sentinelRowStart = height * rowBytes;
    rgba[sentinelRowStart] = (payload.byteLength >> 16) & 0xff;
    rgba[sentinelRowStart + 1] = (payload.byteLength >> 8) & 0xff;
    rgba[sentinelRowStart + 2] = payload.byteLength & 0xff;
    rgba[sentinelRowStart + 3] = 255;

    const hashRowStart = (height + 1) * rowBytes;
    const hashRowPixels = new Uint8Array(rgba.buffer, hashRowStart, rowBytes);
    writeRGB(hashRowPixels, hash, 0);

    const pngBytes = await encodePNG(rgba, width, totalHeight);
    return new Blob([pngBytes as BlobPart], { type: "image/png" });
  }

  /**
   * Restores a MajikBytes instance from a PNG previously produced by
   * {@link toPNG}.
   *
   * The payload length and SHA-3-512 digest are validated before the payload
   * is accepted.
   *
   * @param blob - PNG Blob containing a MajikBytes payload.
   * @returns A restored MajikBytes instance.
   * @throws {MajikBytesError} If the PNG structure, payload, or integrity hash
   * is invalid.
   */
  static async fromPNG(blob: Blob): Promise<MajikBytes> {
    const { rgba, width, height } = await MajikBytes._decodePNGToRGBA(blob);

    if (height < 3) {
      throw new MajikBytesError(
        "PNG is too short to contain data + sentinel + hash rows",
        "INVALID_INPUT",
      );
    }

    const rowBytes = width * 4;

    let sentinelRow = -1;
    let originalLength = 0;

    for (let y = height - 2; y >= 0; y--) {
      const rowStart = y * rowBytes;
      const r = rgba[rowStart];
      const g = rgba[rowStart + 1];
      const b = rgba[rowStart + 2];
      const possibleLength = (r << 16) | (g << 8) | b;

      if (possibleLength === 0) continue;

      let isSentinel = true;
      for (let i = 4; i < rowBytes; i += 4) {
        if (
          rgba[rowStart + i] !== 0 ||
          rgba[rowStart + i + 1] !== 0 ||
          rgba[rowStart + i + 2] !== 0
        ) {
          isSentinel = false;
          break;
        }
      }

      if (isSentinel) {
        sentinelRow = y;
        originalLength = possibleLength;
        break;
      }
    }

    if (sentinelRow === -1) {
      throw new MajikBytesError(
        "fromPNG: sentinel row not found — image was not produced by toPNG",
        "INVALID_INPUT",
      );
    }

    const hashRowIndex = sentinelRow + 1;
    if (hashRowIndex >= height) {
      throw new MajikBytesError(
        "fromPNG: no hash row present after sentinel",
        "INVALID_INPUT",
      );
    }

    const hashRowStart = hashRowIndex * rowBytes;
    const hashRowPixels = new Uint8Array(
      rgba.buffer,
      rgba.byteOffset + hashRowStart,
      rowBytes,
    );
    const storedHash = readRGB(hashRowPixels, 0, HASH_BYTE_LENGTH);

    const prefixed = readRGB(rgba, 0, originalLength);

    const digest = sha3_512(prefixed);
    if (!MajikBytes._constantTimeEqual(digest, storedHash)) {
      throw new MajikBytesError(
        "fromPNG: SHA-3-512 hash mismatch — payload is corrupt or tampered",
        "INVALID_INPUT",
      );
    }

    const { sourceType, version, fileMeta } = decodePrefix(prefixed);
    return new MajikBytes(prefixed, sourceType, version, fileMeta);
  }

  /**
   * Encodes the prefixed payload as a base64 text representation.
   *
   * The resulting text contains the format version, encoded payload, and
   * SHA-3-512 integrity digest.
   *
   * @returns A text Blob containing the encoded payload.
   */
  async toTXT(): Promise<Blob> {
    const payload = this._prefixed;
    const hash = sha3_512(payload);
    const hashHex = uint8ToHex(hash);
    const b64 = uint8ToBase64(payload);

    const content = [`MAJIKBYTES:v${CURRENT_VERSION}`, b64, hashHex].join("\n");

    return new Blob([content], { type: "text/plain" });
  }

  /**
   * Restores a MajikBytes instance from a TXT file previously produced by
   * {@link toTXT}.
   *
   * @param blob - TXT Blob containing a MajikBytes payload.
   * @returns A restored MajikBytes instance.
   * @throws {MajikBytesError} If the header, payload encoding, or integrity
   * digest is invalid.
   */
  static async fromTXT(blob: Blob): Promise<MajikBytes> {
    const text = await MajikBytes._readBlobAsText(blob);
    const lines = text.split("\n");

    if (lines.length < 3) {
      throw new MajikBytesError(
        "fromTXT: file does not contain the expected 3-line structure",
        "INVALID_INPUT",
      );
    }

    const magic = lines[0]!.trim();
    if (!magic.startsWith("MAJIKBYTES:v")) {
      throw new MajikBytesError(
        "fromTXT: missing MAJIKBYTES header — file was not produced by toTXT",
        "INVALID_INPUT",
      );
    }

    const declaredVersion = parseInt(magic.replace("MAJIKBYTES:v", ""), 10);
    if (isNaN(declaredVersion)) {
      throw new MajikBytesError(
        "fromTXT: invalid version in header",
        "INVALID_INPUT",
      );
    }

    const b64Line = lines[1]!.trim();
    const hashLine = lines[2]!.trim();

    let prefixed: Uint8Array;
    try {
      prefixed = base64ToUint8(b64Line);
    } catch {
      throw new MajikBytesError(
        "fromTXT: invalid base-64 data",
        "CORRUPT_DATA",
      );
    }

    const digest = sha3_512(prefixed);
    const digestHex = uint8ToHex(digest);

    if (!MajikBytes._constantTimeEqualStrings(digestHex, hashLine)) {
      throw new MajikBytesError(
        "fromTXT: SHA-3-512 hash mismatch — payload is corrupt or tampered",
        "INVALID_INPUT",
      );
    }

    const { sourceType, version, fileMeta } = decodePrefix(prefixed);
    return new MajikBytes(prefixed, sourceType, version, fileMeta);
  }

  /**
   * Validates whether a PNG contains a structurally valid MajikBytes payload.
   *
   * The PNG MIME type, minimum structure, payload length metadata, and
   * SHA-3-512 digest are checked.
   *
   * @param blob - PNG Blob or File to validate.
   * @returns Validation status and a human-readable diagnostic message.
   */
  static async isValidPNG(
    blob: Blob | File,
  ): Promise<MajikBytesValidationResult> {
    if (blob.type !== "image/png") {
      return {
        isValid: false,
        message: "Invalid MIME type. Expected 'image/png'.",
      };
    }

    try {
      const { rgba, width, height } = await MajikBytes._decodePNGToRGBA(blob);

      if (height < 3) {
        return {
          isValid: false,
          message: "PNG is too short to contain data, sentinel, and hash rows.",
        };
      }

      return MajikBytes._verifyPNGFooterAndHash(rgba, width, height);
    } catch (err) {
      return {
        isValid: false,
        message: `Validation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Validates whether a TXT file contains a valid MajikBytes payload.
   *
   * @param blob - TXT Blob or File to validate.
   * @returns Validation status and a human-readable diagnostic message.
   */
  static async isValidTXT(
    blob: Blob | File,
  ): Promise<MajikBytesValidationResult> {
    try {
      await MajikBytes.fromTXT(blob);
      return { isValid: true, message: "Valid MajikBytes TXT." };
    } catch (err) {
      return {
        isValid: false,
        message: `Validation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Computes the PNG dimensions required to store a payload.
   *
   * @param byteCount - Number of payload bytes.
   * @returns Calculated PNG width and data-row height.
   */
  static _computeDimensions(byteCount: number): PNGDimensions {
    return computeDimensions(byteCount);
  }

  /**
   * Validates the PNG footer metadata and payload integrity hash.
   *
   * @param rgba - Decoded RGBA pixel data.
   * @param width - PNG width in pixels.
   * @param height - PNG height in pixels.
   * @returns Validation status and diagnostic information.
   */
  private static _verifyPNGFooterAndHash(
    rgba: Uint8Array,
    width: number,
    height: number,
  ): MajikBytesValidationResult {
    return verifyPNGFooterAndHash(rgba, width, height);
  }

  /**
   * Decodes PNG binary data into RGBA pixels and image dimensions.
   *
   * @param blob - PNG Blob to decode.
   * @returns Decoded RGBA pixels and image dimensions.
   */
  private static async _decodePNGToRGBA(
    blob: Blob,
  ): Promise<{ rgba: Uint8Array; width: number; height: number }> {
    return await decodePNGToRGBA(blob);
  }

  /**
   * Reads a Blob as UTF-8 text.
   *
   * @param blob - Blob to read.
   * @returns Blob contents as a string.
   */
  private static async _readBlobAsText(blob: Blob): Promise<string> {
    return await readBlobAsText(blob);
  }

  /**
   * Compares two byte arrays using a constant-time comparison.
   *
   * @param a - First byte array.
   * @param b - Second byte array.
   * @returns `true` when both arrays contain the same bytes.
   */
  private static _constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
    return constantTimeEqual(a, b);
  }

  /**
   * Compares two strings using a constant-time comparison.
   *
   * Used for comparing encoded integrity digests.
   *
   * @param a - First string.
   * @param b - Second string.
   * @returns `true` when both strings are equal.
   */
  private static _constantTimeEqualStrings(a: string, b: string): boolean {
    return constantTimeEqualStrings(a, b);
  }

  /**
   * Asserts that the stored source type matches the type required by a
   * conversion method.
   *
   * @param expected - Required source type.
   * @param method - Name of the method performing the assertion.
   * @throws {MajikBytesError} If the stored source type does not match.
   */
  private _assertType(expected: MajikBytesSourceType, method: string): void {
    if (this.sourceType !== expected) {
      throw new MajikBytesError(
        `${method}: source type is "${this.sourceType}", expected "${expected}"`,
        "TYPE_MISMATCH",
      );
    }
  }

  /**
   * Normalises a supported JavaScript value into the internal prefixed
   * payload representation.
   *
   * @param input - Value to normalise.
   * @returns Prefixed payload, source type, and optional file metadata.
   * @throws {MajikBytesError} If the input type is unsupported or cannot be
   * serialised.
   */
  private static async _normalise(input: unknown): Promise<PrefixedPayload> {
    const enc = new TextEncoder();

    if (input instanceof Uint8Array) {
      return {
        prefixed: encodePrefix(toConcreteUint8Array(input), "uint8array"),
        sourceType: "uint8array",
      };
    }

    if (input instanceof ArrayBuffer) {
      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(new Uint8Array(input)),
          "arraybuffer",
        ),
        sourceType: "arraybuffer",
      };
    }

    if (ArrayBuffer.isView(input)) {
      const v = input as ArrayBufferView;
      const raw = toConcreteUint8Array(
        new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength),
      );

      return {
        prefixed: encodePrefix(raw, "arraybuffer"),
        sourceType: "arraybuffer",
      };
    }

    if (typeof File !== "undefined" && input instanceof File) {
      const ab = await input.arrayBuffer();
      const raw = toConcreteUint8Array(new Uint8Array(ab));

      const meta: FileMeta = {
        filename: input.name || "blob",
        mimetype: input.type || "application/octet-stream",
      };

      return {
        prefixed: encodePrefix(raw, "file", meta),
        sourceType: "file",
        fileMeta: meta,
      };
    }

    if (input instanceof Blob) {
      const ab = await input.arrayBuffer();
      const raw = toConcreteUint8Array(new Uint8Array(ab));

      const meta: FileMeta = {
        filename: "blob",
        mimetype: input.type || "application/octet-stream",
      };

      return {
        prefixed: encodePrefix(raw, "blob", meta),
        sourceType: "blob",
        fileMeta: meta,
      };
    }

    if (typeof input === "string") {
      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(enc.encode(input)),
          "string",
        ),
        sourceType: "string",
      };
    }

    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        throw new MajikBytesError(
          "Input number must be finite",
          "INVALID_INPUT",
        );
      }

      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(enc.encode(String(input))),
          "number",
        ),
        sourceType: "number",
      };
    }

    if (typeof input === "bigint") {
      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(enc.encode(String(input))),
          "bigint",
        ),
        sourceType: "bigint",
      };
    }

    if (typeof input === "boolean") {
      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(enc.encode(String(input))),
          "boolean",
        ),
        sourceType: "boolean",
      };
    }

    if (typeof input === "object" && input !== null) {
      let serialised: string;

      try {
        serialised = JSON.stringify(input);
      } catch (err) {
        throw new MajikBytesError(
          `Input object is not JSON-serialisable: ${(err as Error).message}`,
          "INVALID_INPUT",
        );
      }

      return {
        prefixed: encodePrefix(
          toConcreteUint8Array(enc.encode(serialised)),
          "json",
        ),
        sourceType: "json",
      };
    }

    throw new MajikBytesError(
      `Unsupported input type: ${typeof input}`,
      "INVALID_INPUT",
    );
  }
}

// Freeze static methods
Object.freeze(MajikBytes);

// Freeze instance methods
Object.freeze(MajikBytes.prototype);
