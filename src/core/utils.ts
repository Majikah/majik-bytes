import {
  CURRENT_VERSION,
  PREFIX_BASE_LENGTH,
  TAG_TO_TYPE,
  TYPE_TAG,
} from "./constants.js";
import { MajikBytesError } from "./errors.js";
import { FileMeta, MajikBytesSourceType } from "./types.js";

/**
 * Result of decoding a MajikBytes payload prefix.
 *
 * Contains the source type and format version encoded in the prefix, optional
 * file metadata, and the byte offset at which the raw payload begins.
 */
interface DecodedPrefix {
  /**
   * Original source type represented by the payload.
   */
  sourceType: MajikBytesSourceType;

  /**
   * Prefix format version encoded in the payload.
   */
  version: number;

  /**
   * File metadata decoded from the prefix.
   *
   * Present only when {@link sourceType} is `file`.
   */
  fileMeta?: FileMeta;

  /**
   * Byte offset within the prefixed buffer where the raw payload begins.
   */
  payloadOffset: number;
}

/**
 * Prepends the MajikBytes type and version metadata to a raw payload.
 *
 * Non-file payloads use the fixed prefix:
 *
 * ```text
 * [type tag][version][raw payload]
 * ```
 *
 * File payloads include variable-length UTF-8 filename and MIME-type metadata
 * between the version bytes and the raw payload.
 *
 * @param raw - Raw payload bytes to prefix.
 * @param sourceType - Source type represented by the payload.
 * @param fileMeta - Optional filename and MIME type metadata for `file` values.
 * @returns A new Uint8Array containing the complete prefixed payload.
 */
export function encodePrefix(
  raw: Uint8Array,
  sourceType: MajikBytesSourceType,
  fileMeta?: FileMeta,
): Uint8Array {
  const enc = new TextEncoder();
  const tagByte = TYPE_TAG[sourceType];
  const verByte = CURRENT_VERSION;

  if (sourceType === "file") {
    const nameBytes = enc.encode(fileMeta?.filename ?? "blob");
    const mimeBytes = enc.encode(
      fileMeta?.mimetype ?? "application/octet-stream",
    );

    const headerLen =
      PREFIX_BASE_LENGTH + 2 + nameBytes.byteLength + 2 + mimeBytes.byteLength;
    const buf = new ArrayBuffer(headerLen + raw.byteLength);
    const out = new Uint8Array(buf) as Uint8Array;
    const view = new DataView(buf);

    out[0] = tagByte;
    out[1] = verByte;
    view.setUint16(2, nameBytes.byteLength);
    out.set(nameBytes, 4);
    view.setUint16(4 + nameBytes.byteLength, mimeBytes.byteLength);
    out.set(mimeBytes, 4 + nameBytes.byteLength + 2);
    out.set(raw, headerLen);
    return out;
  }

  const buf = new ArrayBuffer(PREFIX_BASE_LENGTH + raw.byteLength);
  const out = new Uint8Array(buf) as Uint8Array;
  out[0] = tagByte;
  out[1] = verByte;
  out.set(raw, PREFIX_BASE_LENGTH);
  return out;
}

/**
 * Decodes the MajikBytes prefix from a prefixed payload.
 *
 * The decoder identifies the original source type, reads the stored format
 * version, and determines where the raw payload begins. File payloads also
 * have their filename and MIME type metadata decoded.
 *
 * @param prefixed - Complete prefixed payload.
 * @returns Decoded prefix metadata and raw-payload offset.
 * @throws {MajikBytesError} If the payload is too short or contains an
 * unrecognised source-type tag.
 */
export function decodePrefix(prefixed: Uint8Array): DecodedPrefix {
  if (prefixed.byteLength < PREFIX_BASE_LENGTH) {
    throw new MajikBytesError("Prefixed payload too short", "CORRUPT_DATA");
  }

  const tagByte = prefixed[0];
  const version = prefixed[1];

  const sourceType = TAG_TO_TYPE[tagByte];
  if (sourceType === undefined) {
    throw new MajikBytesError(
      `Unknown type tag: 0x${tagByte.toString(16).padStart(2, "0")}`,
      "CORRUPT_DATA",
    );
  }

  if (sourceType !== "file") {
    return { sourceType, version, payloadOffset: PREFIX_BASE_LENGTH };
  }

  const view = new DataView(
    prefixed.buffer,
    prefixed.byteOffset,
    prefixed.byteLength,
  );
  const dec = new TextDecoder();
  const nameLen = view.getUint16(2);
  const nameBytes = prefixed.subarray(4, 4 + nameLen);
  const mimeOffset = 4 + nameLen;
  const mimeLen = view.getUint16(mimeOffset);
  const mimeBytes = prefixed.subarray(mimeOffset + 2, mimeOffset + 2 + mimeLen);
  const payloadOffset = mimeOffset + 2 + mimeLen;

  return {
    sourceType,
    version,
    fileMeta: {
      filename: dec.decode(nameBytes),
      mimetype: dec.decode(mimeBytes),
    },
    payloadOffset,
  };
}

/**
 * Creates an independent Uint8Array containing a copy of the supplied bytes.
 *
 * This prevents the returned array from sharing its backing buffer with the
 * source array.
 *
 * @param src - Source byte array to copy.
 * @returns A new Uint8Array with the same byte contents.
 */
export function toConcreteUint8Array(src: Uint8Array): Uint8Array {
  const buf = new ArrayBuffer(src.byteLength);
  const out = new Uint8Array(buf);
  out.set(src);
  return out as Uint8Array;
}

/**
 * Concatenates multiple byte arrays into one contiguous Uint8Array.
 *
 * @param arrays - Byte arrays to concatenate in order.
 * @returns A new Uint8Array containing all input bytes.
 */
export function concatBuffers(arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((n, a) => n + a.byteLength, 0);
  const buf = new ArrayBuffer(total);
  const out = new Uint8Array(buf) as Uint8Array;
  let offset = 0;

  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }

  return out;
}

/**
 * Encodes a Uint8Array as a base64 string.
 *
 * @param bytes - Bytes to encode.
 * @returns Base64 representation of the input bytes.
 */
export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";

  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

/**
 * Decodes a base64 string into a Uint8Array.
 *
 * @param b64 - Base64-encoded string.
 * @returns Decoded bytes.
 * @throws {MajikBytesError} If the input is not valid base64.
 */
export function base64ToUint8(b64: string): Uint8Array {
  try {
    const binary = atob(b64);
    const buf = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buf);

    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
  } catch {
    throw new MajikBytesError("Invalid base-64 string", "CORRUPT_DATA");
  }
}

/**
 * Encodes a Uint8Array as a lowercase hexadecimal string.
 *
 * @param bytes - Bytes to encode.
 * @returns Lowercase hexadecimal representation of the input bytes.
 */
export function uint8ToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Asserts that a value is neither `null` nor `undefined`.
 *
 * @param value - Value to validate.
 * @param label - Name used in the resulting error message.
 * @throws {MajikBytesError} If the value is `null` or `undefined`.
 */
export function assertDefined(value: unknown, label: string): void {
  if (value === undefined || value === null) {
    throw new MajikBytesError(
      `${label} must not be null or undefined`,
      "INVALID_INPUT",
    );
  }
}

/**
 * Asserts that a byte array contains at least one byte.
 *
 * @param bytes - Byte array to validate.
 * @param label - Name used in the resulting error message.
 * @throws {MajikBytesError} If the byte array is empty.
 */
export function assertNonEmpty(bytes: Uint8Array, label: string): void {
  if (bytes.byteLength === 0) {
    throw new MajikBytesError(
      `${label}: byte array must not be empty`,
      "INVALID_INPUT",
    );
  }
}

/**
 * Asserts that a value is a string.
 *
 * @param value - Value to validate.
 * @param label - Name used in the resulting error message.
 * @throws {MajikBytesError} If the value is not a string.
 */
export function assertString(value: unknown, label: string): void {
  if (typeof value !== "string") {
    throw new MajikBytesError(
      `${label} must be a string, got ${typeof value}`,
      "ASSERTION_FAILED",
    );
  }
}

/**
 * Asserts that a value is a finite JavaScript number.
 *
 * @param value - Value to validate.
 * @param label - Name used in the resulting error message.
 * @throws {MajikBytesError} If the value is not a finite number.
 */
export function assertNumber(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MajikBytesError(
      `${label} must be a finite number, got ${typeof value}`,
      "ASSERTION_FAILED",
    );
  }
}

/**
 * Asserts that a value is a non-null object and not an array.
 *
 * @param value - Value to validate.
 * @param label - Name used in the resulting error message.
 * @throws {MajikBytesError} If the value is not an object or is an array.
 */
export function assertPlainObject(value: unknown, label: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MajikBytesError(
      `${label} must be a plain object`,
      "ASSERTION_FAILED",
    );
  }
}
