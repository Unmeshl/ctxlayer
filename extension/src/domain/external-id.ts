/**
 * Job id for one attempt. A canceled attempt keeps this id; the next attempt of the same
 * message uses a higher generation. The page never uses this as the message's identity.
 */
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

/**
 * Spec v1.5: trim the ends, collapse runs of spaces and tabs, keep every newline.
 * Blank lines stay. CRLF and LF are the same line break.
 */
export function normalizeMessageText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t]+/g, " ").trim();
}

/** The chat in this URL. The path, without a query or a trailing slash. Position is not part of it. */
export function conversationIdFromUrl(url: string): string {
  try {
    const path = new URL(url, "https://localhost").pathname.replace(/\/+$/, "");
    return path || "/";
  } catch {
    return "/";
  }
}

/** A path that is not a saved conversation yet. `/new` and `/chat/new` qualify. A chat id does not. */
export function isNewChatPath(path: string): boolean {
  const normalized = path.replace(/\/+$/, "") || "/";
  if (normalized === "/" || normalized === "/new") return true;
  return normalized.split("/").pop() === "new";
}

/** user or assistant. Missing or any other value is rejected. There is no default. */
export function messageRole(role: unknown): "user" | "assistant" {
  if (role === "user" || role === "assistant") return role;
  throw new Error("missing role");
}

/**
 * Identity of one chat message (spec v1.5). No message index.
 * With the site's own message id: site and that id. The conversation path is left out.
 * Without an id: site, conversation path, role, and a hash of the normalized text.
 * The same text and role in one conversation is one post.
 */
export async function stableMessageKey(parts: {
  site: string;
  url: string;
  siteMessageId?: string | null;
  text: string;
  role?: string;
}): Promise<string> {
  const siteId = parts.siteMessageId?.trim() ?? "";
  if (siteId) return [parts.site, siteId].join("\u001f");
  const conversation = conversationIdFromUrl(parts.url);
  const role = messageRole(parts.role);
  const textHash = await sha256(normalizeMessageText(parts.text));
  return [parts.site, conversation, role, textHash].join("\u001f");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Auto-save only opens a preview, and only when the user has opted in. */
export function shouldAutoPreview(autoSave: boolean, role: string, alreadyShown: boolean): boolean {
  return autoSave === true && role === "assistant" && !alreadyShown;
}
