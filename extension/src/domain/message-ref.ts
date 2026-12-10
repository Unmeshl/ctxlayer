import { conversationIdFromUrl, isNewChatPath, normalizeMessageText, stableMessageKey } from "./external-id";

/**
 * Identity (spec v1.5) is site + conversation path + role + normalized text.
 * There is no message index. Normalization trims the ends, collapses runs of
 * spaces and tabs, and keeps every newline. A site message id is the key by itself.
 *
 * Known limit: editing a message's own text while it is queued orphans the
 * original job. The edited text is a different message, and the original can
 * only be canceled from the popup review.
 *
 * A fresh element with no record under its content key binds to the newest
 * stored job in this conversation and role whose confirm-time text is a prefix
 * of the current text. The binding is read from stored job data, so a re-render
 * or a reload still finds it.
 */

/** The key for one chat element. */
export interface MessageRef {
  key: string;
  siteId: string | null;
}

export interface MessagePeer {
  element: Element;
  text: string;
  siteMessageId?: string | null;
  role?: string;
}

/** A queued job or a posted/terminal record the page can bind a fresh element to. */
export interface StoredMessage {
  messageKey: string;
  jobId: string;
  role: string;
  path: string;
  site: string;
  text: string;
  at: number;
}

const last = new WeakMap<Element, MessageRef>();
/** The job key captured when this element queued or posted. Dies with the element. */
const jobs = new WeakMap<Element, string>();
let pass: WeakMap<Element, MessageRef> | null = null;

/** One mutation pass shares one computation. The next pass computes again. */
export function beginMessagePass(): void {
  pass = new WeakMap();
}

export function endMessagePass(): void {
  pass = null;
}

/**
 * The only place a message key is built.
 * Id-less: site, conversation path, hash of the normalized text.
 */
export async function messageRef(
  block: Element,
  input: { site: string; url: string; siteMessageId: string | null; text: string; role?: string; peers?: MessagePeer[] },
): Promise<MessageRef> {
  const cached = pass?.get(block);
  if (cached) return cached;
  const peers = [...(input.peers ?? [])];
  if (!peers.some((peer) => peer.element === block)) {
    peers.push({ element: block, text: input.text, siteMessageId: input.siteMessageId, role: input.role });
  }
  for (const peer of peers) {
    if (pass?.has(peer.element)) continue;
    const siteId = peer.siteMessageId?.trim() || null;
    const key = await stableMessageKey({
      site: input.site,
      url: input.url,
      siteMessageId: siteId,
      text: peer.text,
      role: peer.role ?? input.role,
    });
    const ref = { key, siteId };
    pass?.set(peer.element, ref);
    last.set(peer.element, ref);
  }
  return pass?.get(block) ?? last.get(block)!;
}

/**
 * No record under the content key: bind the newest same-role job in this
 * conversation whose confirm-time text is a prefix of the current text.
 */
export function bindStoredMessage(input: {
  contentKey: string;
  site: string;
  path: string;
  role: string;
  text: string;
  stored: StoredMessage[];
}): { messageKey: string; jobId: string } {
  const direct = input.stored.find((item) => item.messageKey === input.contentKey);
  if (direct) return { messageKey: direct.messageKey, jobId: direct.jobId };
  const current = normalizeMessageText(input.text);
  const path = conversationIdFromUrl(input.path);
  const matches = input.stored.filter((item) => {
    if (item.site !== input.site || item.role !== input.role) return false;
    if (conversationIdFromUrl(item.path) !== path) return false;
    const prior = normalizeMessageText(item.text);
    if (!prior) return false;
    return current.startsWith(prior);
  });
  matches.sort((a, b) => b.at - a.at);
  const best = matches[0];
  if (!best) return { messageKey: input.contentKey, jobId: "" };
  return { messageKey: best.messageKey, jobId: best.jobId };
}

export function readMessageRef(block: Element): MessageRef | null {
  return last.get(block) ?? null;
}

/** Set when this element queues or posts. The next pass still computes the content key separately. */
export function rememberJob(element: Element, jobKey: string): void {
  if (jobKey) jobs.set(element, jobKey);
}

export function rememberedJob(element: Element): string | null {
  return jobs.get(element) ?? null;
}

/**
 * Pill, preview, and both Cancel buttons.
 * The element's own job wins while that key is still live. Otherwise the content key.
 */
export function resolveMessageKey(element: Element, contentKey: string, liveKeys?: ReadonlySet<string>): string {
  const pointed = jobs.get(element);
  if (!pointed) return contentKey;
  if (liveKeys && !liveKeys.has(pointed)) return contentKey;
  return pointed;
}

/** Rewrite the conversation path inside an id-less key. A site-id key has no path. */
export function shiftConversationKey(key: string, site: string, fromPath: string, toPath: string): string {
  const parts = key.split("\u001f");
  if (parts.length < 3 || parts[0] !== site || parts[1] !== fromPath) return key;
  parts[1] = toPath;
  return parts.join("\u001f");
}

/** Same moment the service worker moves live id-less jobs off a new-chat path. */
export function rekeyMessageRefs(
  blocks: Element[],
  input: { site: string; fromPath: string; toPath: string },
): number {
  if (!isNewChatPath(input.fromPath) || isNewChatPath(input.toPath) || input.fromPath === input.toPath) return 0;
  let moved = 0;
  for (const block of blocks) {
    const ref = last.get(block);
    if (!ref || ref.siteId) continue;
    const next = shiftConversationKey(ref.key, input.site, input.fromPath, input.toPath);
    if (next === ref.key) continue;
    ref.key = next;
    const pointed = jobs.get(block);
    if (pointed) jobs.set(block, shiftConversationKey(pointed, input.site, input.fromPath, input.toPath));
    moved += 1;
  }
  return moved;
}

/** Test isolation. The next pass computes from the text again. Job pointers stay on their elements. */
export function resetMessageRefCounts(): void {
  pass = null;
}
