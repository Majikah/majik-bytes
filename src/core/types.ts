/**
 * Metadata preserved for values originating from a Blob or File.
 */
export interface FileMeta {
  /**
   * Original filename associated with the source value.
   */
  filename: string;

  /**
   * Original MIME type associated with the source value.
   *
   * Falls back to `application/octet-stream` when the source does not provide
   * a MIME type.
   */
  mimetype: string;
}

/**
 * Internal representation of a value after it has been normalised by
 * {@link MajikBytes.create}.
 *
 * The prefixed payload contains the source-type information and any metadata
 * required to restore the original value.
 */
export interface PrefixedPayload {
  /**
   * Complete versioned payload including its type prefix and optional
   * metadata.
   */
  prefixed: Uint8Array;

  /**
   * Identifies the original JavaScript value type represented by the payload.
   */
  sourceType: MajikBytesSourceType;

  /**
   * Metadata associated with Blob or File sources.
   */
  fileMeta?: FileMeta;
}

/**
 * JSON-serialisable representation of a MajikBytes instance.
 *
 * The payload is encoded as base64 so the complete byte representation can be
 * safely transported through JSON.
 */
export interface MajikBytesJSON {
  /**
   * Base64-encoded complete prefixed payload.
   */
  data: string;

  /**
   * Byte length of the decoded prefixed payload.
   */
  length: number;
}

/**
 * Calculated dimensions and capacity information for a MajikBytes PNG.
 */
export interface PNGDimensions {
  /**
   * Width of the PNG in pixels.
   */
  width: number;

  /**
   * Number of data rows required to store the payload.
   */
  height: number;

  /**
   * Number of pixels available for payload data.
   */
  dataPixels: number;

  /**
   * Number of rows allocated to payload data.
   */
  dataRows: number;
}

/**
 * Result returned by MajikBytes validation methods.
 *
 * The result contains both a machine-readable validity flag and a
 * human-readable diagnostic message.
 */
export interface MajikBytesValidationResult {
  /**
   * Indicates whether the supplied data is a valid MajikBytes payload.
   */
  isValid: boolean;

  /**
   * Human-readable validation result or diagnostic message.
   */
  message: string;
}

/**
 * Identifies the original value type stored by a MajikBytes instance.
 *
 * This value is encoded as the source-type discriminator in the internal
 * payload prefix and is used to determine which restoration method should be
 * used.
 *
 * Supported source types:
 * - `string` — UTF-8 encoded string.
 * - `json` — JSON-serialisable object or array.
 * - `uint8array` — Uint8Array value.
 * - `arraybuffer` — ArrayBuffer value.
 * - `blob` — Blob value.
 * - `file` — File value with filename and MIME type metadata.
 * - `number` — Finite JavaScript number.
 * - `bigint` — JavaScript bigint.
 * - `boolean` — JavaScript boolean.
 */
export type MajikBytesSourceType =
  /** UTF-8 encoded JavaScript string. */
  | "string"

  /** JSON-serialisable object or array. */
  | "json"

  /** Uint8Array value. */
  | "uint8array"

  /** ArrayBuffer value. */
  | "arraybuffer"

  /** Blob value. */
  | "blob"

  /** File value with preserved filename and MIME type metadata. */
  | "file"

  /** Finite JavaScript number. */
  | "number"

  /** JavaScript bigint value. */
  | "bigint"

  /** JavaScript boolean value. */
  | "boolean";
