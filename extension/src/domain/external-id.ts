/** Stable id: sha256 of site, chat path, message index, and text. A retry posts the same id. */
export async function messageExternalId(parts: {
  site: string;
  path: string;
  index: number;
  text: string;
  generation?: number;
}): Promise<string> {
  const generation = parts.generation ?? 0;
  const material = [parts.site, parts.path, String(parts.index), parts.text, String(generation)].join("\u001f");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Auto-save only opens a preview, and only when the user has opted in. */
export function shouldAutoPreview(autoSave: boolean, role: string, alreadyShown: boolean): boolean {
  return autoSave === true && role === "assistant" && !alreadyShown;
}
