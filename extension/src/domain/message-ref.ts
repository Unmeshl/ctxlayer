import { conversationIdFromUrl, isNewChatPath, normalizeMessageText, stableMessageKey } from "./external-id";

/**
 * Known limit: identical normalized text with an identical anchor, deleted and
 * re-rendered, is indistinguishable. The anchor is the nearest preceding message
 * whose text differs, or none at the start of the thread. Nothing left in the DOM
 * tells two such copies apart.
 */

/** The key for one chat element, from the current thread, not from mount history. */
export interface MessageRef {
  key: string;
  siteId: string | null;
  rank: number;
}

export interface MessagePeer {
  element: Element;
  text: string;
  siteMessageId?: string | null;
}

const last = new WeakMap<Element, MessageRef>();
let pass: WeakMap<Element, MessageRef> | null = null;

/** One mutation pass shares one computation. The next pass computes again. */
export function beginMessagePass(): void {
  pass = new WeakMap();
}

export function endMessagePass(): void {
  pass = null;
}

function connected(element: Element): boolean {
  return element.isConnected !== false;
}

/**
 * The only place a message key is built. Id-less keys are a pure function of the
 * connected messages in document order. A site message id is the key by itself.
 */
export async function messageRef(
  block: Element,
  input: { site: string; url: string; siteMessageId: string | null; text: string; peers?: MessagePeer[] },
): Promise<MessageRef> {
  const cached = pass?.get(block);
  if (cached) return cached;
  const peers = input.peers ?? [{ element: block, text: input.text, siteMessageId: input.siteMessageId }];
  const assigned = await assignPass(input.site, input.url, peers);
  if (pass) {
    for (const [element, ref] of assigned) pass.set(element, ref);
  }
  for (const [element, ref] of assigned) last.set(element, ref);
  return assigned.get(block) ?? last.get(block)!;
}

export function readMessageRef(block: Element): MessageRef | null {
  return last.get(block) ?? null;
}

async function assignPass(site: string, url: string, peers: MessagePeer[]): Promise<Map<Element, MessageRef>> {
  const live = peers.filter((peer) => connected(peer.element));
  const norms = live.map((peer) => normalizeMessageText(peer.text));
  const out = new Map<Element, MessageRef>();
  for (let index = 0; index < live.length; index += 1) {
    const peer = live[index]!;
    const siteId = peer.siteMessageId?.trim() || null;
    if (siteId) {
      const key = await stableMessageKey({ site, url, siteMessageId: siteId, text: peer.text });
      out.set(peer.element, { key, siteId, rank: 0 });
      continue;
    }
    const norm = norms[index]!;
    let anchor = "";
    for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
      if (norms[earlier] !== norm) {
        anchor = norms[earlier]!;
        break;
      }
    }
    let rank = 0;
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (norms[earlier] !== norm) continue;
      let earlierAnchor = "";
      for (let back = earlier - 1; back >= 0; back -= 1) {
        if (norms[back] !== norm) {
          earlierAnchor = norms[back]!;
          break;
        }
      }
      if (earlierAnchor === anchor) rank += 1;
    }
    const key = await stableMessageKey({ site, url, siteMessageId: null, text: peer.text, anchorText: anchor, rank });
    out.set(peer.element, { key, siteId: null, rank });
  }
  return out;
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
    const parts = ref.key.split("\u001f");
    if (parts.length < 4 || parts[0] !== input.site || parts[1] !== input.fromPath) continue;
    parts[1] = input.toPath;
    ref.key = parts.join("\u001f");
    moved += 1;
  }
  return moved;
}

/** Test isolation. The next pass computes from the DOM again. */
export function resetMessageRefCounts(): void {
  pass = null;
}
