// src/core/png/decoder.ts

import { MajikBytesError } from "../errors.js";
import { toConcreteUint8Array } from "../utils.js";
import { decode as decodePNG } from "fast-png";

/**
 * Decodes a PNG Blob into raw RGBA pixel data using the Canvas API.
 *
 * This implementation relies on `createImageBitmap` and `OffscreenCanvas`,
 * which may be subject to browser privacy and anti-fingerprinting protections.
 *
 * @deprecated Use {@link decodePNGToRGB} instead. The Canvas-based
 * decoder may trigger browser fingerprinting protections, particularly in
 * privacy-focused browsers such as Brave.
 *
 * @param blob - PNG image data to decode.
 * @returns A promise resolving to the decoded RGBA pixels and image dimensions.
 * @throws {MajikBytesError} If the OffscreenCanvas 2D context cannot be acquired.
 * @throws {DOMException} If the browser cannot decode the supplied image.
 */
export async function decodePNGToRGBALegacy(blob: Blob): Promise<{
  rgba: Uint8Array;
  width: number;
  height: number;
}> {
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });

  const { width, height } = bitmap;

  const canvas = new OffscreenCanvas(width, height);

  const ctx = canvas.getContext("2d", {
    willReadFrequently: true,
    colorSpace: "srgb",
  });

  if (!ctx) {
    throw new MajikBytesError(
      "decodePNGToRGBA: could not acquire 2D context from OffscreenCanvas",
      "INVALID_INPUT",
    );
  }

  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const imageData = ctx.getImageData(0, 0, width, height);

  return {
    rgba: toConcreteUint8Array(new Uint8Array(imageData.data.buffer)),
    width,
    height,
  };
}

/**
 * Decodes a PNG Blob directly from its binary representation into raw RGBA
 * pixel data using `fast-png`.
 *
 * This implementation does not rely on browser image decoding, Canvas,
 * ImageBitmap, or other graphics APIs, making it suitable for environments
 * where browser privacy or anti-fingerprinting protections may interfere
 * with Canvas-based PNG decoding.
 *
 * @param blob - PNG image data to decode.
 * @returns A promise resolving to the decoded RGBA pixels and image dimensions.
 * @throws {MajikBytesError} If the PNG binary cannot be decoded.
 */
export async function decodePNGToRGBA(blob: Blob): Promise<{
  rgba: Uint8Array;
  width: number;
  height: number;
}> {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const pngData = new Uint8Array(arrayBuffer);

    // Decode PNG binary directly into raw RGBA bytes without Canvas APIs.
    const decoded = decodePNG(pngData);

    // Construct a standard Uint8Array view over the decoded pixel buffer.
    const rgba = new Uint8Array(
      decoded.data.buffer,
      decoded.data.byteOffset,
      decoded.data.byteLength,
    );

    return {
      rgba,
      width: decoded.width,
      height: decoded.height,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    throw new MajikBytesError(
      `decodePNGToRGB: failed to decode PNG binary — ${message}`,
      "INVALID_INPUT",
    );
  }
}