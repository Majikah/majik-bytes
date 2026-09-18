export function base64ToUint8Array(base64: string): Uint8Array {
  // Optional: Make it compatible with URL-safe base64 by replacing - and _
  const normalizedBase64 = base64.replace(/-/g, "+").replace(/_/g, "/");
  
  const binary = atob(normalizedBase64);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes; // Return Uint8Array directly
}

