/**
 * Error categories emitted by MajikBytes operations.
 *
 * The code provides a stable programmatic way to distinguish expected error
 * conditions without parsing the human-readable error message.
 */
export type MajikBytesErrorCode =
  /** Input is missing, invalid, or otherwise unsupported. */
  | "INVALID_INPUT"

  /** Encoded data is malformed, inconsistent, or fails integrity checks. */
  | "CORRUPT_DATA"

  /** The requested operation does not match the stored source type. */
  | "TYPE_MISMATCH"

  /** The requested functionality is intentionally not implemented. */
  | "NOT_IMPLEMENTED"

  /** An internal or caller-facing assertion failed. */
  | "ASSERTION_FAILED";

/**
 * Error thrown by MajikBytes operations.
 *
 * The error message is prefixed with `[MajikBytes]` and the {@link code}
 * property provides a stable machine-readable error category.
 */
export class MajikBytesError extends Error {
  /**
   * Machine-readable category describing why the operation failed.
   */
  readonly code: MajikBytesErrorCode;

  /**
   * Creates a MajikBytesError.
   *
   * @param message - Human-readable description of the failure.
   * @param code - Machine-readable error category.
   */
  constructor(message: string, code: MajikBytesErrorCode) {
    super(`[MajikBytes] ${message}`);
    this.name = "MajikBytesError";
    this.code = code;
  }
}

// Freeze static methods
Object.freeze(MajikBytesError);

// Freeze instance methods
Object.freeze(MajikBytesError.prototype);
