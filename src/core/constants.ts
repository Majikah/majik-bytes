import { MajikBytesSourceType } from "./types.js";

/**
 * Length of a SHA-3-512 digest in bytes.
 *
 * SHA-3-512 always produces a 512-bit (64-byte) digest.
 */
export const HASH_BYTE_LENGTH = 64;

/**
 * Current version of the MajikBytes payload prefix format.
 *
 * Increment this value whenever the prefix layout changes in a way that
 * requires a different encoding or decoding strategy.
 */
export const CURRENT_VERSION = 1;

/**
 * Stable numeric discriminator assigned to each supported MajikBytes source
 * type.
 *
 * These tag values are part of the serialized payload format and must remain
 * stable across versions. Changing an existing value would make previously
 * encoded payloads ambiguous or undecodable.
 */
export const TYPE_TAG: Record<MajikBytesSourceType, number> = {
  string: 0x00,
  json: 0x01,
  uint8array: 0x02,
  arraybuffer: 0x03,
  blob: 0x04,
  file: 0x05,
  number: 0x06,
  bigint: 0x07,
  boolean: 0x08,
};

/**
 * Reverse lookup table for {@link TYPE_TAG}.
 *
 * Maps a serialized numeric type tag back to its corresponding
 * {@link MajikBytesSourceType}.
 */
export const TAG_TO_TYPE: Record<number, MajikBytesSourceType> =
  Object.fromEntries(
    Object.entries(TYPE_TAG).map(([k, v]) => [v, k as MajikBytesSourceType]),
  );

/**
 * Minimum length of the MajikBytes payload prefix in bytes.
 *
 * Every prefix begins with:
 * - byte `0`: source-type tag from {@link TYPE_TAG};
 * - byte `1`: prefix format version from {@link CURRENT_VERSION}.
 *
 * File payloads append variable-length filename and MIME-type metadata after
 * these two bytes.
 */
export const PREFIX_BASE_LENGTH = 2;

/**
 * MajikBytes prefix layout.
 *
 * Base layout:
 *
 * ```text
 * Byte 0   : type tag
 * Byte 1   : format version
 * ```
 *
 * File-specific extension:
 *
 * ```text
 * Bytes 2-3                     : filename length N (big-endian Uint16)
 * Bytes 4-(4+N-1)               : filename UTF-8 bytes
 * Bytes (4+N)-(4+N+1)           : MIME type length M (big-endian Uint16)
 * Bytes (4+N+2)-(4+N+2+M-1)     : MIME type UTF-8 bytes
 * ```
 *
 * The raw payload follows immediately after the prefix.
 *
 * This layout is part of the MajikBytes serialization format and should remain
 * synchronized with the corresponding prefix encoder and decoder.
 */
