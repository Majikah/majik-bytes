// src/core/png/dimensions.ts

import type { PNGDimensions } from "../types.js";
import { MajikBytesError } from "../errors.js";

/**
 * Computes the PNG dimensions required to encode a payload.
 *
 * The width is forced to at least 22 pixels so that the
 * 64-byte SHA-3-512 hash can fit safely in the final hash row.
 */
export function computeDimensions(byteCount: number): PNGDimensions {
  if (byteCount <= 0) {
    throw new MajikBytesError(
      "Cannot compute dimensions for empty byte array",
      "INVALID_INPUT",
    );
  }

  const requiredPixels = Math.ceil(byteCount / 3);

  let width = Math.ceil(Math.sqrt(requiredPixels));

  if (width < 22) {
    width = 22;
  }

  const dataRows = Math.ceil(requiredPixels / width);
  const dataPixels = width * dataRows;

  return {
    width,
    height: dataRows,
    dataPixels,
    dataRows,
  };
}
