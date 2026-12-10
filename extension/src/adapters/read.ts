import { normalizeMessageText } from "../domain/external-id";
import type { SiteSelectors, Turn } from "../shared/types";

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  index: number;
  order: number;
  block: HTMLElement;
  actionRow: HTMLElement | null;
  /** The site's own message id, when the adapter's attribute is on this node. */
  siteId: string | null;
}

export function queryFirst(root: ParentNode, selectors: string[]): Element | null {
  for (const selector of selectors) {
    if (!selector.trim()) continue;
    const found = root.querySelector(selector);
    if (found) return found;
  }
  return null;
}

export function queryAll(root: ParentNode, selectors: string[]): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const selector of selectors) {
    if (!selector.trim()) continue;
    root.querySelectorAll(selector).forEach((el) => {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    });
  }
  return out;
}

function documentBefore(a: Element, b: Element): number {
  if (a === b) return 0;
  const pos = a.compareDocumentPosition(b);
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

export function readMessages(doc: Document, selectors: SiteSelectors): ChatMessage[] {
  const users = queryAll(doc, selectors.userMessage).map((el) => toMessage(el, "user", selectors));
  const assistants = queryAll(doc, selectors.assistantMessage).map((el) => toMessage(el, "assistant", selectors));
  const raw = [...users, ...assistants].filter((message) => message.text);
  const outer = raw.filter((message) => !raw.some((other) => other.block !== message.block && other.block.contains(message.block)));
  return outer
    .sort((a, b) => documentBefore(a.block, b.block))
    .map((message, index) => ({ ...message, index, order: index }));
}

export function latestTurns(doc: Document, selectors: SiteSelectors): { user: Turn | null; assistant: Turn | null; turns: Turn[] } {
  const messages = readMessages(doc, selectors);
  const user = [...messages].reverse().find((m) => m.role === "user") ?? null;
  const assistant = [...messages].reverse().find((m) => m.role === "assistant") ?? null;
  const turns = [user, assistant]
    .filter((m): m is ChatMessage => m != null)
    .sort((a, b) => a.order - b.order)
    .map(toTurn);
  return { user: user ? toTurn(user) : null, assistant: assistant ? toTurn(assistant) : null, turns };
}

/** The message list. The adapter's thread root when it is in the page, otherwise the node that holds every message. Body only when neither exists. */
export function findThread(doc: Document, selectors: SiteSelectors): HTMLElement {
  if (selectors.thread?.length) {
    const marked = queryFirst(doc, selectors.thread);
    if (isHtml(marked)) return marked;
  }
  const messages = readMessages(doc, selectors);
  let node: HTMLElement | null = messages[0]?.block.parentElement ?? null;
  while (node && node !== doc.documentElement) {
    if (messages.every((message) => node!.contains(message.block))) return node;
    node = node.parentElement;
  }
  return doc.body;
}

/** Re-read one message from its node. Streaming updates the text; the node stays. */
export function messageOnBlock(doc: Document, selectors: SiteSelectors, block: HTMLElement): ChatMessage | null {
  return readMessages(doc, selectors).find((message) => message.block === block) ?? null;
}

/** True when this message, or a stop control for the latest answer, is still streaming. */
export function messageIsStreaming(block: HTMLElement, doc: Document, selectors: SiteSelectors): boolean {
  const names = selectors.streaming ?? [];
  if (!names.length) return false;
  if (queryFirst(block, names)) return true;
  if (!queryFirst(doc, names)) return false;
  const assistants = queryAll(doc, selectors.assistantMessage);
  const last = assistants[assistants.length - 1];
  return last === block || Boolean(last && last.contains(block));
}

/**
 * Watch the message list, and move that watch when the list root is disconnected.
 * The body observer is childList and subtree so a nested swap is visible, and its
 * callback only checks isConnected, throttled. A URL change re-resolves too.
 */
export function watchThread(doc: Document, selectors: () => SiteSelectors, onMutate: () => void, onNavigate?: () => void): () => void {
  const ViewObserver = doc.defaultView?.MutationObserver ?? MutationObserver;
  let current: HTMLElement | null = null;
  let list: MutationObserver | null = null;
  let rootCheck = 0;
  const attach = (notify: boolean) => {
    const next = findThread(doc, selectors());
    if (current === next && next.isConnected && list) return;
    list?.disconnect();
    current = next;
    list = new ViewObserver(() => onMutate());
    list.observe(next, { childList: true, subtree: true });
    if (notify) onMutate();
  };
  attach(false);
  const checkRoot = () => {
    rootCheck = 0;
    if (!current || !current.isConnected) attach(true);
  };
  const body = new ViewObserver(() => {
    if (rootCheck) return;
    const timer = doc.defaultView?.setTimeout(checkRoot, 40) ?? 0;
    rootCheck = timer as unknown as number;
  });
  body.observe(doc.body, { childList: true, subtree: true });
  const view = doc.defaultView;
  const onNav = () => {
    onNavigate?.();
    if (!current || !current.isConnected) attach(true);
  };
  view?.addEventListener("popstate", onNav);
  const hist = view?.history;
  const push = hist?.pushState.bind(hist);
  const replace = hist?.replaceState.bind(hist);
  if (hist && push && replace) {
    hist.pushState = (data, unused, url) => {
      push(data, unused, url);
      onNav();
    };
    hist.replaceState = (data, unused, url) => {
      replace(data, unused, url);
      onNav();
    };
  }
  const navigation = (view as (Window & { navigation?: EventTarget }) | null)?.navigation;
  navigation?.addEventListener("navigatesuccess", onNav);
  return () => {
    list?.disconnect();
    body.disconnect();
    if (rootCheck) doc.defaultView?.clearTimeout(rootCheck);
    view?.removeEventListener("popstate", onNav);
    navigation?.removeEventListener("navigatesuccess", onNav);
    if (hist && push && replace) {
      hist.pushState = push;
      hist.replaceState = replace;
    }
  };
}

export function findComposer(doc: Document, selectors: SiteSelectors): HTMLElement | null {
  const el = queryFirst(doc, selectors.composer);
  return isHtml(el) ? el : null;
}

export function findComposerBox(composer: HTMLElement, selectors: SiteSelectors): HTMLElement {
  let el: HTMLElement | null = composer;
  while (el) {
    const current: HTMLElement = el;
    if (selectors.composerBox.some((selector) => selector && current.matches(selector))) return current;
    el = current.parentElement;
  }
  return composer;
}

function toMessage(el: Element, role: ChatMessage["role"], selectors: SiteSelectors): ChatMessage {
  const block = isHtml(el) ? el : el.parentElement!;
  const text = messageText(block, selectors);
  const row = queryFirst(block, selectors.actionRow);
  return {
    role,
    text,
    index: 0,
    order: 0,
    block,
    actionRow: isHtml(row) ? row : null,
    siteId: siteMessageId(block, selectors),
  };
}

function siteMessageId(block: HTMLElement, selectors: SiteSelectors): string | null {
  for (const name of selectors.messageId ?? []) {
    const value = block.getAttribute(name)?.trim();
    if (value) return value;
  }
  return null;
}

function isHtml(el: Element | null): el is HTMLElement {
  return !!el && el.nodeType === 1;
}

function isTextControl(el: HTMLElement): el is HTMLTextAreaElement | HTMLInputElement {
  return el.tagName === "TEXTAREA" || el.tagName === "INPUT";
}

function toTurn(m: ChatMessage): Turn {
  return { role: m.role, text: m.text, extId: `${m.role}:${m.index}:${fnv(m.text)}`, order: m.order, index: m.index };
}

function isElementNode(node: Node): node is HTMLElement {
  return node.nodeType === Node.ELEMENT_NODE;
}

function isBlockTag(el: HTMLElement): boolean {
  return /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TD|TH|TR|UL)$/.test(el.tagName);
}

/** Block elements and <br> keep their line breaks. Runs of spaces are left for normalization. */
function textWithBreaks(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!isElementNode(node)) return [...node.childNodes].map(textWithBreaks).join("");
  if (node.tagName === "BR") return "\n";
  let out = "";
  for (const child of node.childNodes) {
    if (isElementNode(child) && isBlockTag(child)) {
      if (out && !out.endsWith("\n")) out += "\n";
      out += textWithBreaks(child);
      if (out && !out.endsWith("\n")) out += "\n";
    } else {
      out += textWithBreaks(child);
    }
  }
  return out;
}

function messageText(block: HTMLElement, selectors: SiteSelectors): string {
  const inner = queryFirst(block, selectors.messageText);
  const source = inner && inner !== block ? inner : block;
  const clone = source.cloneNode(true) as HTMLElement;
  if (clone.nodeType === Node.ELEMENT_NODE) {
    if (selectors.actionRow.length) clone.querySelectorAll(selectors.actionRow.join(",")).forEach((node) => node.remove());
    clone.querySelectorAll("[data-ctxlayer-host]").forEach((node) => node.remove());
  }
  return normalizeMessageText(textWithBreaks(clone));
}

function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

const BLOCK_RE = /\[Room context · [\s\S]*?\[End room context\]\n?/;

export function insertAtCaret(composer: HTMLElement, text: string): void {
  const block = text.endsWith("\n") ? text : `${text}\n`;
  if (isTextControl(composer)) {
    const value = composer.value;
    const start = composer.selectionStart ?? value.length;
    const before = value.slice(0, start);
    const after = value.slice(start);
    const prefix = before.trim() ? (before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n") : "";
    const next = before + prefix + block + after;
    composer.value = next;
    const caret = (before + prefix + block).length;
    composer.selectionStart = caret;
    composer.selectionEnd = caret;
    composer.focus();
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  composer.focus();
  const current = composer.textContent ?? "";
  const sel = composer.ownerDocument.getSelection();
  let caretNode: Node = composer;
  let caretOffset = composer.childNodes.length;
  if (sel && sel.rangeCount && composer.contains(sel.anchorNode)) {
    caretNode = sel.anchorNode!;
    caretOffset = sel.anchorOffset;
  }
  const before = textBefore(composer, caretNode, caretOffset);
  const prefix = before.trim() ? "\n\n" : "";
  const node = composer.ownerDocument.createTextNode(prefix + block);
  if (caretNode === composer) {
    const ref = composer.childNodes[caretOffset] ?? null;
    composer.insertBefore(node, ref);
  } else if (caretNode instanceof Text) {
    const rest = caretNode.splitText(caretOffset);
    caretNode.parentNode?.insertBefore(node, rest);
  } else {
    composer.append(node);
  }
  const range = composer.ownerDocument.createRange();
  range.setStart(node, node.textContent?.length ?? 0);
  range.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(range);
  composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
  void current;
}

export function undoInsert(composer: HTMLElement, text: string): "removed" | "edited" {
  const block = text.endsWith("\n") ? text : `${text}\n`;
  if (isTextControl(composer)) {
    const value = composer.value;
    const at = value.indexOf(block.trimEnd());
    if (at < 0) return "edited";
    const end = at + block.trimEnd().length;
    const lead = value.slice(Math.max(0, at - 2), at) === "\n\n" ? 2 : value.slice(Math.max(0, at - 1), at) === "\n" ? 1 : 0;
    composer.value = value.slice(0, at - lead) + value.slice(end);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    return "removed";
  }
  const needle = block.trimEnd();
  for (const node of [...composer.childNodes]) {
    if (!(node instanceof Text)) continue;
    const text = node.textContent ?? "";
    const bare = text.replace(/^\n+/, "").trimEnd();
    if (bare !== needle) continue;
    node.remove();
    composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return "removed";
  }
  return "edited";
}

function textBefore(root: HTMLElement, node: Node, offset: number): string {
  if (node === root) {
    return [...root.childNodes].slice(0, offset).map((n) => n.textContent ?? "").join("");
  }
  if (node instanceof Text) return (node.textContent ?? "").slice(0, offset);
  return "";
}

export { BLOCK_RE };
