const encoder = new TextEncoder();

/**
 * SHA-256 over uint64_be(utf8 byte length) || utf8 bytes, for each body, in order.
 * Returns lowercase hex. The digest is what the server stores. The bodies are not.
 */
export async function hashBodies(bodies: string[]): Promise<string> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const body of bodies) {
    const utf8 = encoder.encode(body);
    const len = new Uint8Array(8);
    new DataView(len.buffer).setBigUint64(0, BigInt(utf8.length), false);
    parts.push(len, utf8);
    total += 8 + utf8.length;
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    buf.set(part, offset);
    offset += part.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
