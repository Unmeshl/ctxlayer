import { conversationIdFromUrl, isNewChatPath, messageRole, normalizeMessageText, stableMessageKey } from "./external-id";

/**
 * Identity (spec v1.5) is site + conversation path + role + normalized text.
 * There is no message index. Normalization trims the ends, collapses runs of
 * spaces and tabs, and keeps every newline. A site message id is the key by itself.
 *
 * Known limit: editing a message's own text while it is queued orphans the
 * original job. The edited text is a different message, and the original can
 * only be canceled from the popup review.
 *
 * A fresh id-less element binds by prefix only to a live queued job from the
 * last 5 minutes, and only when no connected element still holds that job.
 * The prefix must end on a word boundary. Posted, failed, and canceled records
 * match only when the content key is exact. A site message id never prefix-binds.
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

/** How long a queued job may be reattached to a replacement of its own element. */
export const PREFIX_BIND_MS = 5 * 60 * 1000;

/** A queued job or a posted record the page can match. Prefix binding uses only status "waiting". */
export interface StoredMessage {
  messageKey: string;
  jobId: string;
  role: string;
  path: string;
  site: string;
  text: string;
  at: number;
  status: "waiting" | "failed" | "expired" | "posted";
}

const last = new WeakMap<Element, MessageRef>();
/** The job key captured when this element queued or posted. Dies with the element. */
const jobs = new WeakMap<Element, string>();
/** Connected elements that already hold a job. A new reply must not take their key. */
const owners = new Map<string, Set<Element>>();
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
    const role = siteId ? undefined : messageRole(peer.role ?? input.role);
    const key = await stableMessageKey({
      site: input.site,
      url: input.url,
      siteMessageId: siteId,
      text: peer.text,
      role,
    });
    const ref = { key, siteId };
    pass?.set(peer.element, ref);
    last.set(peer.element, ref);
  }
  return pass?.get(block) ?? last.get(block)!;
}

/** The character after a prefix is a break, or the two texts are the same. "Sure" does not match "Surely". */
export function prefixAtWordBoundary(current: string, prior: string): boolean {
  if (!prior || !current.startsWith(prior)) return false;
  if (current.length === prior.length) return true;
  return /[\s\p{P}]/u.test(current.charAt(prior.length));
}

function jobHeldByOther(jobKey: string, element?: Element): boolean {
  const set = owners.get(jobKey);
  if (!set) return false;
  for (const held of set) {
    if (element && held === element) continue;
    if (held.isConnected !== false) return true;
  }
  return false;
}

/**
 * Exact content key always wins, including a posted record.
 * A prefix binds only an id-less message to a live queued job from the last
 * 5 minutes, when that job's element is gone (or this is the same element)
 * and the next character is whitespace or punctuation.
 */
export function bindStoredMessage(input: {
  contentKey: string;
  site: string;
  path: string;
  role: string;
  text: string;
  siteMessageId?: string | null;
  element?: Element;
  now?: number;
  stored: StoredMessage[];
}): { messageKey: string; jobId: string } {
  const direct = input.stored.find((item) => item.messageKey === input.contentKey);
  if (direct) return { messageKey: direct.messageKey, jobId: direct.jobId };
  if (input.siteMessageId?.trim()) return { messageKey: input.contentKey, jobId: "" };
  const now = input.now ?? Date.now();
  const current = normalizeMessageText(input.text);
  const path = conversationIdFromUrl(input.path);
  const matches = input.stored.filter((item) => {
    if (item.status !== "waiting") return false;
    if (item.site !== input.site || item.role !== input.role) return false;
    if (conversationIdFromUrl(item.path) !== path) return false;
    if (!item.at || now - item.at > PREFIX_BIND_MS || now < item.at) return false;
    if (jobHeldByOther(item.messageKey, input.element)) return false;
    const prior = normalizeMessageText(item.text);
    return prefixAtWordBoundary(current, prior);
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
  if (!jobKey) return;
  const previous = jobs.get(element);
  if (previous && previous !== jobKey) owners.get(previous)?.delete(element);
  jobs.set(element, jobKey);
  const held = owners.get(jobKey) ?? new Set<Element>();
  held.add(element);
  owners.set(jobKey, held);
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
  owners.clear();
}
