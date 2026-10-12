import { MajikBytesError } from "./errors.js";

/**
 * Reads a Blob as UTF-8 text using the browser's FileReader API.
 *
 * @param blob - Blob containing the text data to read.
 * @returns A promise resolving to the Blob contents as a string.
 * @throws {MajikBytesError} With code `INVALID_INPUT` if the Blob cannot be
 * read successfully.
 */
export function readBlobAsText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      resolve(reader.result as string);
    };

    reader.onerror = () => {
      reject(
        new MajikBytesError("fromTXT: failed to read blob", "INVALID_INPUT"),
      );
    };

    reader.readAsText(blob);
  });
}
