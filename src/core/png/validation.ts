// src/core/png/validation.ts

import { sha3_512 } from "@noble/hashes/sha3.js";

import type { MajikBytesValidationResult } from "../types.js";

import { HASH_BYTE_LENGTH } from "../constants.js";
import { readRGB } from "./utils.js";
import { constantTimeEqual } from "../comparison.js";

/**
 * Verifies the MajikBytes PNG sentinel row and SHA-3-512 hash row.
 */
export function verifyPNGFooterAndHash(
  rgba: Uint8Array,
  width: number,
  height: number,
): MajikBytesValidationResult {
  const rowBytes = width * 4;

  let sentinelRow = -1;
  let originalLength = 0;

  for (let y = height - 2; y >= 0; y--) {
    const rowStart = y * rowBytes;

    const possibleLength =
      (rgba[rowStart] << 16) | (rgba[rowStart + 1] << 8) | rgba[rowStart + 2];

    if (possibleLength === 0) {
      continue;
    }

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
    return {
      isValid: false,
      message: "Sentinel row not found. Image was not produced by MajikBytes.",
    };
  }

  const hashRowIndex = sentinelRow + 1;

  if (hashRowIndex >= height) {
    return {
      isValid: false,
      message: "Hash row is missing.",
    };
  }

  const hashRowStart = hashRowIndex * rowBytes;

  if (hashRowStart + rowBytes > rgba.byteLength) {
    return {
      isValid: false,
      message: "Hash row is truncated.",
    };
  }

  const hashRowPixels = new Uint8Array(
    rgba.buffer,
    rgba.byteOffset + hashRowStart,
    rowBytes,
  );

  const storedHash = readRGB(hashRowPixels, 0, HASH_BYTE_LENGTH);

  const payloadBytes = readRGB(rgba, 0, originalLength);

  const digest = sha3_512(payloadBytes);

  if (!constantTimeEqual(digest, storedHash)) {
    return {
      isValid: false,
      message: "SHA-3-512 hash mismatch. Payload may be corrupt or tampered.",
    };
  }

  return {
    isValid: true,
    message: "Valid MajikBytes PNG.",
  };
}
