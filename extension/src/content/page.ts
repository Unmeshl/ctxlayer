import css from "../ui/ui.css";
import { checkIcon, layersIcon, upIcon } from "../ui/icons";
import { findComposer, findComposerBox, insertAtCaret, messageIsStreaming, messageOnBlock, readMessages, undoInsert, watchThread, type ChatMessage } from "../adapters/read";
import { pillStyle, placeComposerPill, popoverPlacement, themeFromBackground, type Box } from "../domain/anchor";
import { conversationIdFromUrl, isNewChatPath } from "../domain/external-id";
import { beginMessagePass, endMessagePass, holdMessages, messageRef, readMessageRef, rekeyMessageRefs, rememberJob, resolveMessageKey, shiftConversationKey, type StoredMessage } from "../domain/message-ref";
import { MOUNT_DEBOUNCE_MS, POST_STABLE_MS, clearPostingPill, nextPillTrack, postPillReady, previewWentStale, reconcileFlushedPosts, type PillTrack } from "../domain/post-ready";
import type { InsertDraft } from "../domain/format";
import { FRESH_BOX_WAIT_MS, FRESH_COPY, FRESH_DRAFT_HINT, FRESH_HINT, FRESH_NOT_OPENED_PILL, FRESH_OFFERS_OFF, FRESH_OPENED, FRESH_OPENING, FRESH_WONT_OFFER, freshCounter, freshEmpty, freshLoading, freshOfferLine, freshTitle, freshUnreachable, showFreshPill } from "../domain/fresh-chat";
import { applyFreshNotNow, applyOpenResult, dismissFreshForNow, fillBlockedDialog, freshDismissedForNow, freshPillHidden, placeFreshSeed } from "./fresh-seed";
import { fillSavePopover, paintSavePill } from "./save-pill";
import { SAVE_COPY, saveIndicator, turnShouldSave, type SaveFail } from "../domain/save-turn";
import { POST_COPY, alreadyPostedBody, batchPostedToast, conflictBody, postedToast, roomRejected, tooLateToCancel, waitingBody, waitingToast } from "../domain/post-copy";
import { formatClock } from "../domain/format";
import { POST_CAP } from "../shared/settings";
import type { SiteId, SiteSelectors } from "../shared/types";

interface TrackedPost {
  messageKey?: string;
  jobId?: string;
  role?: string;
  raw?: string;
  index: number;
  path: string;
  status: "waiting" | "failed" | "expired" | "posted";
  externalId: string;
  queuedAt: number;
  room: string;
  failReason: "" | "rejected" | "forbidden" | "conflict";
  summary: string;
  postedAt?: number | null;
}

interface PageStatus {
  enabled: boolean;
  room: string;
  agent: string;
  autoSave: boolean;
  saveEveryTurn: boolean;
  saveEveryTurnSince: number | null;
  savePaused: boolean;
  offerFreshChat: boolean;
  freshDismissed: boolean;
  freshContext: boolean;
  reachable: boolean;
  selectors?: SiteSelectors;
  posts?: TrackedPost[];
}

const savedTurns = new Set<string>();
let savingNow = false;
const textSeen = new Map<string, PillTrack>();
/** Message keys that still have a job or a posted record. The element pointer is used only while its key is here. */
let liveMessageKeys = new Set<string>();
let statusEpoch = 0;
let requestMount: () => void = () => undefined;
const pageId = crypto.randomUUID();
let conversationPath = "";
let activeRoom = "";
let refreshPill: () => Promise<void> = async () => undefined;
let activeSelectors: SiteSelectors = {
  composer: [],
  composerBox: [],
  userMessage: [],
  assistantMessage: [],
  actionRow: [],
  messageText: [],
};

export function startPage(site: SiteId, base: SiteSelectors): void {
  const flag = `__ctxlayer_${site}`;
  const w = window as unknown as Record<string, boolean>;
  if (w[flag]) return;
  w[flag] = true;
  let selectors = base;
  let status: PageStatus = { enabled: false, room: "", agent: "", autoSave: false, saveEveryTurn: false, saveEveryTurnSince: null, savePaused: false, offerFreshChat: true, freshDismissed: false, freshContext: false, reachable: false };
  const hosts = new Map<string, HTMLElement>();
  let armed = false;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "composer-check") {
      sendResponse({ found: Boolean(findComposer(document, selectors)) });
      return;
    }
    if (message.type === "disable") {
      hosts.forEach((host) => host.remove());
      hosts.clear();
      status = { ...status, enabled: false };
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "enable") {
      void chrome.runtime.sendMessage({ type: "page-status", site }).then((next: PageStatus) => {
        status = next ?? status;
        activeRoom = status.room || "";
        if (next?.selectors) selectors = next.selectors;
        if (!status.enabled) return;
        arm();
      });
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "open-insert") {
      const host = hosts.get("composer");
      if (host?.shadowRoot) void openInsert(host.shadowRoot, selectors);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "open-selection" && typeof message.text === "string") {
      void openSelection(site, status, selectors, message.text, hosts);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "posts-flushed") {
      statusEpoch += 1;
      status = { ...status, posts: reconcileFlushedPosts(status.posts ?? [], message) };
      liveMessageKeys = new Set(messageKeysOf(status));
      applyFlush(site, status, hosts, message);
      void refreshPill();
      sendResponse({ ok: true });
    }
  });

  void chrome.runtime.sendMessage({ type: "page-status", site }).then((next: PageStatus) => {
    status = next ?? status;
    activeRoom = status.room || "";
    if (next?.selectors) selectors = next.selectors;
    if (!status.enabled) return;
    arm();
    void claimSeed(site, selectors);
  });

  const draw = () => {
    void mountFresh();
  };

  async function mountFresh(): Promise<void> {
    const epoch = ++statusEpoch;
    try {
      const next = (await chrome.runtime.sendMessage({ type: "page-status", site })) as PageStatus | undefined;
      if (epoch !== statusEpoch) return;
      if (next) {
        status = next;
        liveMessageKeys = new Set(messageKeysOf(status));
        activeRoom = status.room || activeRoom;
        if (next.selectors) selectors = next.selectors;
      }
    } catch {
      /* keep the last status and still paint */
    }
    if (epoch !== statusEpoch) return;
    await mount(site, selectors, status, hosts, epoch);
  }

  refreshPill = mountFresh;
  requestMount = () => {
    void mountFresh();
  };

  function arm(): void {
    if (!armed) {
      armed = true;
      conversationPath = conversationIdFromUrl(location.href);
      watchThread(document, () => selectors, () => schedule(draw), () => {
        const next = conversationIdFromUrl(location.href);
        const from = conversationPath;
        if (next === from) return;
        conversationPath = next;
        if (!isNewChatPath(from) || isNewChatPath(next)) return;
        const blocks = readMessages(document, selectors).map((message) => message.block);
        rekeyMessageRefs(blocks, { site, fromPath: from, toPath: next });
        liveMessageKeys = new Set([...liveMessageKeys].map((key) => shiftConversationKey(key, site, from, next)));
        void chrome.runtime.sendMessage({ type: "rekey-posts", site, fromPath: from, toPath: next, pageId });
      });
      window.addEventListener("resize", () => schedule(draw));
      document.addEventListener("scroll", () => schedule(draw), true);
    }
    draw();
  }
}

let scheduled = 0;
function schedule(draw: () => void): void {
  window.clearTimeout(scheduled);
  scheduled = window.setTimeout(draw, MOUNT_DEBOUNCE_MS);
}

let mountGeneration = 0;
let pillWait = 0;

function messageKeysOf(status: PageStatus): string[] {
  return (status.posts ?? []).map((job) => job.messageKey).filter((key): key is string => Boolean(key));
}

async function mount(site: SiteId, selectors: SiteSelectors, status: PageStatus, hosts: Map<string, HTMLElement>, epoch = statusEpoch): Promise<void> {
  const generation = ++mountGeneration;
  activeSelectors = selectors;
  const messages = readMessages(document, selectors);
  mountComposer(site, selectors, hosts, status, messages);
  const now = Date.now();
  let waitMs = 0;
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  const peers = messages.map((message) => ({ element: message.block, text: message.text, siteMessageId: message.siteId, role: message.role }));
  beginMessagePass();
  if (peers[0]) {
    await messageRef(peers[0].element, { site, url: location.href, siteMessageId: peers[0].siteMessageId ?? null, text: peers[0].text, role: peers[0].role, peers });
  }
  const path = conversationIdFromUrl(location.href);
  const stored = storedMessages(site, status);
  holdMessages(
    peers.flatMap((peer) => {
      const contentKey = readMessageRef(peer.element)?.key;
      if (!contentKey) return [];
      return [{ element: peer.element, contentKey, site, path, role: peer.role || "", text: peer.text, siteMessageId: peer.siteMessageId }];
    }),
    stored,
  );
  const jobByKey = new Map(stored.map((item) => [item.messageKey, item.jobId]));
  const rows = messages.map((message) => {
    const key = pillKey(message);
    const track = nextPillTrack(textSeen.get(key), message.text, now);
    textSeen.set(key, track);
    const streaming = messageIsStreaming(message.block, document, selectors);
    const last = message.block === lastAssistant?.block;
    const ready = postPillReady(track, now, streaming, last);
    if (!ready) waitMs = Math.max(waitMs, Math.max(POST_STABLE_MS - (now - track.changedAt), 0));
    const contentKey = readMessageRef(message.block)?.key ?? "";
    const messageKey = resolveMessageKey(message.block, contentKey, liveMessageKeys);
    if (messageKey !== contentKey) liveMessageKeys.add(messageKey);
    return { message, messageKey, jobId: jobByKey.get(messageKey) ?? "", pillKey: key, ready };
  });
  endMessagePass();
  if (generation !== mountGeneration || epoch !== statusEpoch) return;
  window.clearTimeout(pillWait);
  if (waitMs > 0) pillWait = window.setTimeout(() => requestMount(), waitMs);
  const live = new Set<string>(["composer", "selection"]);
  for (const row of rows) {
    if (!row.ready) continue;
    live.add(row.pillKey);
    mountPost(site, status, row.message, row.messageKey, row.pillKey, hosts);
    void maybeSaveTurn(site, status, row.message, row.messageKey, row.ready);
  }
  for (const [key, host] of hosts) {
    if (!live.has(key)) {
      host.remove();
      hosts.delete(key);
    }
  }
}

function pillKey(message: ChatMessage): string {
  if (message.siteId) return `id:${message.siteId}`;
  const block = message.block;
  if (!block.dataset.ctxlayerNode) block.dataset.ctxlayerNode = crypto.randomUUID();
  return `node:${block.dataset.ctxlayerNode}`;
}

function chatStats(messages: ChatMessage[]): { chars: number; userTurns: number } {
  let chars = 0;
  let userTurns = 0;
  for (const message of messages) {
    chars += message.text.length;
    if (message.role === "user") userTurns += 1;
  }
  return { chars, userTurns };
}

function syncOfferPills(root: ShadowRoot, site: SiteId, status: PageStatus, messages: ChatMessage[]): void {
  const fresh = root.querySelector<HTMLButtonElement>("#fresh-chat");
  const save = root.querySelector<HTMLButtonElement>("#save-turns");
  const stats = chatStats(messages);
  const showFresh = showFreshPill({
    settingOn: status.offerFreshChat,
    enabled: status.enabled,
    hasRoom: Boolean(status.room),
    reachable: status.reachable,
    existingChat: !isNewChatPath(location.pathname),
    dismissed: status.freshDismissed,
    chars: stats.chars,
    userTurns: stats.userTurns,
    contextReady: status.freshContext,
  });
  if (fresh) {
    fresh.hidden = freshPillHidden({
      forNow: freshDismissedForNow(site, location.pathname),
      blocked: fresh.dataset.blocked === "1",
      offered: showFresh,
    });
    if (!fresh.hidden) fresh.textContent = fresh.dataset.blocked === "1" ? FRESH_NOT_OPENED_PILL : FRESH_COPY.pill;
  }
  const view = currentSave(status);
  if (save) paintSavePill(save, view);
  void site;
}

function currentSave(status: PageStatus) {
  const posts = status.posts ?? [];
  const expired = posts.some((post) => post.status === "expired");
  const failed = posts.find((post) => post.status === "failed");
  const posted = posts.filter((post) => post.status === "posted" && post.postedAt).sort((a, b) => (b.postedAt ?? 0) - (a.postedAt ?? 0))[0];
  const fail: SaveFail = expired ? "expired" : failed?.failReason === "forbidden" || failed?.failReason === "conflict" ? failed.failReason : failed ? "rejected" : "";
  return saveIndicator({
    on: status.saveEveryTurn,
    siteOn: status.enabled,
    hasRoom: Boolean(status.room),
    paused: status.savePaused,
    saving: savingNow,
    waiting: posts.filter((post) => post.status === "waiting").length,
    savedWhen: posted?.postedAt ? formatClock(new Date(posted.postedAt)) : "",
    fail,
    room: status.room,
  });
}


function maybeSaveTurn(site: SiteId, status: PageStatus, message: ChatMessage, messageKey: string, ready: boolean): void {
  if (message.role !== "assistant") return;
  const finishedAt = textSeen.get(pillKey(message))?.changedAt ?? 0;
  if (!turnShouldSave({ on: status.saveEveryTurn, paused: status.savePaused, finishedAt, since: status.saveEveryTurnSince })) return;
  if (!ready || savedTurns.has(messageKey)) return;
  savedTurns.add(messageKey);
  savingNow = true;
  const savePill = document.querySelector<HTMLElement>("[data-ctxlayer-host='composer']")?.shadowRoot?.querySelector<HTMLButtonElement>("#save-turns");
  if (savePill) paintSavePill(savePill, currentSave(status));
  const messages = readMessages(document, activeSelectors);
  const index = messages.findIndex((item) => item.block === message.block);
  const user = [...messages.slice(0, Math.max(0, index))].reverse().find((item) => item.role === "user");
  if (user) {
    const userKey = `user:${user.text}`;
    if (!savedTurns.has(userKey)) {
      savedTurns.add(userKey);
      void chrome.runtime.sendMessage({ type: "save-turn", site, role: "user", text: user.text, path: location.pathname, index: user.index });
    }
  }
  void chrome.runtime.sendMessage({ type: "save-turn", site, role: "assistant", text: message.text, path: location.pathname, index: message.index, messageKey });
}

async function openFresh(root: ShadowRoot, site: SiteId, status: PageStatus, selectors: SiteSelectors): Promise<void> {
  const pop = popover(root, freshTitle(status.room || "the room"), "above");
  const notNow = armFreshNotNow(pop, root, site);
  pop.body.append(hint(freshLoading(status.room || "the room")));
  const result = (await chrome.runtime.sendMessage({ type: "preview-fresh" })) as { text?: string; trimmed?: boolean; state?: string; used?: number };
  pop.body.replaceChildren();
  if (result?.state === "unreachable") {
    pop.body.append(hint(freshUnreachable()));
    return;
  }
  if (result?.state === "empty") {
    pop.body.append(hint(freshEmpty(status.room || "the room")));
    return;
  }
  pop.body.append(hint(freshOfferLine(status.room || "the room")));
  const box = document.createElement("div");
  box.className = "pv";
  box.tabIndex = 0;
  box.setAttribute("aria-label", "Preview of the first message of the new chat");
  box.textContent = result?.text ?? "";
  pop.body.append(box, hint(FRESH_HINT));
  const composer = findComposer(document, selectors);
  const typed = composer ? (findComposerBox(composer, selectors)?.textContent ?? "") : "";
  if (typed.trim()) pop.body.append(hint(FRESH_DRAFT_HINT));
  const links = document.createElement("div");
  links.className = "dismiss";
  const ask = linkButton(FRESH_COPY.dontAsk, () => {
    notNow.skip();
    pop.close();
    const pill = root.querySelector<HTMLButtonElement>("#fresh-chat");
    if (pill) pill.hidden = true;
    void chrome.runtime.sendMessage({ type: "dismiss-fresh", site, path: location.pathname });
    toast(root, FRESH_WONT_OFFER, {
      icon: "none",
      action: {
        label: FRESH_COPY.undo,
        onClick: () => {
          void chrome.runtime.sendMessage({ type: "undismiss-fresh", site, path: location.pathname });
          if (pill) pill.hidden = false;
        },
      },
    });
  });
  const off = linkButton(FRESH_COPY.turnOff, () => {
    notNow.skip();
    pop.close();
    const pill = root.querySelector<HTMLButtonElement>("#fresh-chat");
    if (pill) pill.hidden = true;
    void chrome.runtime.sendMessage({ type: "turn-off-fresh" });
    toast(root, FRESH_OFFERS_OFF, {
      icon: "none",
      action: {
        label: FRESH_COPY.undo,
        onClick: () => {
          void chrome.runtime.sendMessage({ type: "undo-turn-off-fresh" });
          if (pill && pill.dataset.blocked !== "1") pill.hidden = false;
        },
      },
    });
  });
  links.append(ask, off);
  pop.body.append(links);
  pop.footer.append(document.createTextNode(freshCounter(result?.used ?? (result?.text?.length ?? 0))));
  pop.footer.append(
    smallButton(FRESH_COPY.notNow, false, () => pop.close()),
    smallButton(FRESH_COPY.open, true, () => {
      notNow.skip();
      pop.close();
      void openFreshTab(root, site, status.room, result?.text ?? "");
    }),
  );
}

async function openFreshTab(root: ShadowRoot, site: SiteId, room: string, text: string): Promise<void> {
  const pill = root.querySelector<HTMLButtonElement>("#fresh-chat");
  if (pill) {
    pill.disabled = true;
    pill.textContent = FRESH_OPENING;
  }
  const opened = (await chrome.runtime.sendMessage({ type: "open-fresh", site, text, room })) as { ok?: boolean };
  if (pill) applyOpenResult(pill, opened?.ok === true);
  if (!opened?.ok) return;
  toast(root, FRESH_OPENED, {
    icon: "none",
    action: {
      label: FRESH_COPY.dontOffer,
      onClick: () => {
        if (pill) pill.hidden = true;
        void chrome.runtime.sendMessage({ type: "dismiss-fresh", site, path: location.pathname });
        toast(root, FRESH_WONT_OFFER, {
          icon: "none",
          action: {
            label: FRESH_COPY.undo,
            onClick: () => {
              void chrome.runtime.sendMessage({ type: "undismiss-fresh", site, path: location.pathname });
              if (pill) pill.hidden = false;
            },
          },
        });
      },
    },
  });
}

function openFreshBlocked(root: ShadowRoot, site: SiteId, status: PageStatus, selectors: SiteSelectors): void {
  const pill = root.querySelector<HTMLButtonElement>("#fresh-chat");
  const pop = popover(root, "Fresh chat", "above");
  const notNow = armFreshNotNow(pop, root, site);
  const holder = document.createElement("div");
  if (pill) {
    fillBlockedDialog(holder, pill, () => {
      notNow.skip();
      pop.close();
      void openFresh(root, site, status, selectors);
    }, () => pop.close());
  }
  pop.body.append(holder);
}

function armFreshNotNow(
  pop: { close: () => void; onClose: (fn: () => void) => void },
  root: ShadowRoot,
  site: SiteId,
): { skip: () => void } {
  let skip = false;
  const onKey = (event: Event) => {
    if ((event as KeyboardEvent).key === "Escape") pop.close();
  };
  root.addEventListener("keydown", onKey);
  pop.onClose(() => {
    root.removeEventListener("keydown", onKey);
    if (skip) return;
    const pill = root.querySelector<HTMLButtonElement>("#fresh-chat");
    if (pill) applyFreshNotNow(pill, site, location.pathname);
    else dismissFreshForNow(site, location.pathname);
  });
  return { skip: () => { skip = true; } };
}

function openSave(root: ShadowRoot, site: SiteId, status: PageStatus): void {
  const view = currentSave(status);
  const pop = popover(root, SAVE_COPY.popTitle, "above");
  const close = () => pop.close();
  fillSavePopover(pop.body, pop.footer, view, {
    pause: () => {
      close();
      void chrome.runtime.sendMessage({ type: "set-save-pause", site, path: location.pathname, paused: true }).then(() => refreshPill());
    },
    resume: () => {
      close();
      void chrome.runtime.sendMessage({ type: "set-save-pause", site, path: location.pathname, paused: false }).then(() => refreshPill());
    },
    cancel: close,
    try: close,
    close,
  });
}

async function claimSeed(site: SiteId, selectors: SiteSelectors): Promise<void> {
  const seed = (await chrome.runtime.sendMessage({ type: "claim-seed", site })) as { text?: string; room?: string } | null;
  const text = seed?.text;
  if (!text) return;
  const root = composerToast();
  await placeFreshSeed({
    text,
    room: seed.room,
    waitMs: FRESH_BOX_WAIT_MS,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    findBox: () => {
      const composer = findComposer(document, selectors);
      return composer ? findComposerBox(composer, selectors) : null;
    },
    copy: (value) => void navigator.clipboard.writeText(value),
    onWait: (line) => toast(root, line, { icon: "none" }),
    onDone: () => root.querySelector(".toast")?.remove(),
    notify: (notice) => {
      if (notice.action === FRESH_COPY.undo) toast(root, notice.text, { icon: "none", undo: notice.run });
      else if (notice.action) toast(root, notice.text, { icon: "none", action: { label: notice.action, onClick: notice.run } });
      else toast(root, notice.text, { icon: "none" });
    },
  });
}

function linkButton(label: string, onClick: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "link";
  node.textContent = label;
  node.addEventListener("click", onClick);
  return node;
}

function composerToast(): ShadowRoot {
  const host = document.querySelector<HTMLElement>("[data-ctxlayer-host='composer']");
  if (host?.shadowRoot) return host.shadowRoot;
  const made = makeHost("composer");
  document.body.append(made);
  return made.shadowRoot!;
}

function mountComposer(site: SiteId, selectors: SiteSelectors, hosts: Map<string, HTMLElement>, status: PageStatus, messages: ChatMessage[]): void {
  const composer = findComposer(document, selectors);
  const box = composer ? findComposerBox(composer, selectors) : null;
  if (!box) {
    hosts.get("composer")?.remove();
    hosts.delete("composer");
    return;
  }
  let host = hosts.get("composer");
  if (!host) {
    host = makeHost("composer");
    hosts.set("composer", host);
    const row = document.createElement("div");
    row.className = "pillrow";
    host.shadowRoot!.append(row);
    const pill = button(row, "rc-pill", [layersIcon(), "Room context"], "Room context");
    pill.addEventListener("click", () => void openInsert(host!.shadowRoot!, selectors));
    const fresh = button(row, "rc-pill", ["↗ Fresh chat"], FRESH_COPY.pill);
    fresh.id = "fresh-chat";
    fresh.addEventListener("click", () => {
      if (fresh.dataset.blocked === "1") {
        openFreshBlocked(host!.shadowRoot!, site, status, selectors);
        return;
      }
      void openFresh(host!.shadowRoot!, site, status, selectors);
    });
    const save = button(row, "rc-pill", ["↑"], "Save every turn");
    save.id = "save-turns";
    save.addEventListener("click", () => openSave(host!.shadowRoot!, site, status));
  }
  syncOfferPills(host.shadowRoot!, site, status, messages);
  if (host.previousElementSibling !== box) box.insertAdjacentElement("afterend", host);
  const rect = box.getBoundingClientRect();
  const place = placeComposerPill(toBox(rect), (pill) => cornersHitSite(pill, host!));
  const style = pillStyle(place);
  host.className = place.mode === "fallback" ? "layer fallback" : "layer";
  for (const [key, value] of Object.entries(style)) host.style.setProperty(key, value);
  if (place.mode === "fallback") document.body.append(host);
  themeHost(host, box);
}

function storedMessages(site: string, status: PageStatus): StoredMessage[] {
  return (status.posts ?? []).flatMap((post) => {
    if (!post.messageKey) return [];
    return [{
      messageKey: post.messageKey,
      jobId: post.jobId || post.externalId || "",
      role: post.role || "",
      path: post.path || "",
      site,
      text: post.raw || "",
      at: post.postedAt || post.queuedAt || 0,
      status: post.status,
    }];
  });
}

async function resolveBlockKey(
  site: string,
  status: PageStatus,
  block: Element,
  siteMessageId: string | null,
  text: string,
  role: string,
  peers: { element: Element; text: string; siteMessageId?: string | null; role?: string }[],
): Promise<{ messageKey: string; jobId: string }> {
  const ref = await messageRef(block, { site, url: location.href, siteMessageId, text, role, peers });
  const path = conversationIdFromUrl(location.href);
  const stored = storedMessages(site, status);
  holdMessages(
    peers.flatMap((peer) => {
      const contentKey = peer.element === block ? ref.key : readMessageRef(peer.element)?.key;
      if (!contentKey) return [];
      return [{
        element: peer.element,
        contentKey,
        site,
        path,
        role: peer.role || role,
        text: peer.text,
        siteMessageId: peer.siteMessageId,
      }];
    }),
    stored,
  );
  const messageKey = resolveMessageKey(block, ref.key, liveMessageKeys);
  if (messageKey !== ref.key) liveMessageKeys.add(messageKey);
  return { messageKey, jobId: stored.find((item) => item.messageKey === messageKey)?.jobId ?? "" };
}

function mountPost(site: SiteId, status: PageStatus, message: ChatMessage, messageKey: string, key: string, hosts: Map<string, HTMLElement>): void {
  let host = hosts.get(key);
  if (!host) {
    host = makeHost(key);
    hosts.set(key, host);
    const block = message.block;
    const pill = button(host.shadowRoot!, "pbtn", [upIcon(), "Post to room"], `Post this message to ${status.room || "the room"}`);
    pill.addEventListener("click", () => {
      const fresh = messageOnBlock(document, activeSelectors, block) ?? message;
      void openPost(host!.shadowRoot!, site, status, activeSelectors, fresh, 0);
    });
  }
  host.dataset.ctxKey = messageKey;
  const matches = (status.posts ?? []).filter((job) => job.messageKey === messageKey);
  const tracked = matches.find((job) => job.status !== "posted" && job.status !== "expired") ?? matches.find((job) => job.status === "posted") ?? matches[0];
  const pill = host.shadowRoot?.querySelector(".pbtn");
  if (pill) {
    if (tracked) paintTrackedPill(pill, tracked);
    else if (!pill.classList.contains("busy")) restorePill(pill, status);
  }
  if (message.actionRow) {
    host.className = "layer";
    if (host.parentElement !== message.actionRow) message.actionRow.append(host);
  } else {
    host.className = "layer block";
    if (host.previousElementSibling !== message.block) message.block.insertAdjacentElement("afterend", host);
  }
  themeHost(host, message.block);
}

async function openInsert(root: ShadowRoot, selectors: SiteSelectors): Promise<void> {
  const pop = popover(root, "Room context");
  pop.body.append(skeleton(), hintSpin(`Getting the latest from ${activeRoom || "the room"}…`));
  const cancel = smallButton("Cancel");
  const insert = smallButton("Insert", true);
  insert.disabled = true;
  pop.footer.append(cancel, insert);
  cancel.addEventListener("click", () => pop.close());
  const result = (await chrome.runtime.sendMessage({ type: "preview-insert" })) as {
    state: string;
    room?: string;
    cap?: number;
    draft?: InsertDraft | null;
  };
  pop.body.replaceChildren();
  pop.footer.replaceChildren();
  const room = result.room || "";
  pop.title.textContent = room ? `Room context · ${room}` : "Room context";
  if (result.state === "signedout") {
    pop.body.append(banner("err", "alert", "You’re signed out", "Sign in to read your room. Your prompt is untouched."));
    pop.footer.append(smallButton("Close", false, () => pop.close()), smallButton("Sign in", true, () => void chrome.runtime.sendMessage({ type: "sign-in" })));
    return;
  }
  if (result.state === "unreachable") {
    pop.body.append(banner("err", "alert", "Can’t reach ctxlayer", "Your prompt is untouched. Check your connection and try again."));
    pop.footer.append(
      smallButton("Close", false, () => pop.close()),
      smallButton("Try again", true, () => void openInsert(root, selectors)),
    );
    return;
  }
  if (!result.draft || result.draft.empty || result.state === "empty" || result.state === "no-room") {
    pop.body.append(banner("", "", "Nothing to insert yet", `There are no messages in ${room}. Post one from a chat, or ask a teammate to.`));
    const again = smallButton("Insert", true);
    again.disabled = true;
    pop.footer.append(smallButton("Close", false, () => pop.close()), again);
    return;
  }
  const draft = result.draft;
  const composer = findComposer(document, selectors);
  if (!composer) {
    pop.body.append(banner("warn", "alert", "Can’t find the prompt box", "This page may have changed. Copy the context and paste it yourself."));
    pop.body.append(previewBox(draft));
    pop.footer.append(
      smallButton("Close", false, () => pop.close()),
      smallButton("Copy", true, () => void navigator.clipboard.writeText(draft.text)),
    );
    return;
  }
  if (draft.trimmed) {
    pop.body.append(
      banner(
        "warn",
        "status",
        "Trimmed to fit",
        `Showing the newest ${(result.cap ?? 2000).toLocaleString("en-US")} of ${draft.total.toLocaleString("en-US")} characters. Older messages are left out.`,
      ),
    );
  }
  const box = previewBox(draft);
  pop.body.append(box);
  pop.body.append(hint("This exact text goes into your prompt box. You press send."));
  const cap = result.cap ?? 2000;
  const counter = document.createElement("span");
  counter.className = "meta";
  counter.textContent = `${draft.used.toLocaleString("en-US")} / ${cap.toLocaleString("en-US")} characters`;
  const doInsert = smallButton("Insert", true, () => {
    insertAtCaret(composer, draft.text);
    pop.close();
    void chrome.runtime.sendMessage({ type: "inserted" });
    toast(root, `Inserted ${draft.text.length} characters. Review, then send.`, () => {
      const outcome = undoInsert(composer, draft.text);
      if (outcome === "edited") toast(root, "Can’t undo, you’ve edited it.");
    });
    composer.focus();
  });
  pop.footer.append(counter, smallButton("Cancel", false, () => pop.close()), doInsert);
  box.focus();
  const onKey = (event: Event) => {
    const key = event as KeyboardEvent;
    if (key.key === "Escape") pop.close();
    if (key.key === "Enter" && (key.ctrlKey || key.metaKey)) doInsert.click();
  };
  root.addEventListener("keydown", onKey);
  pop.onClose(() => root.removeEventListener("keydown", onKey));
}

function currentMessage(selectors: SiteSelectors, message: ChatMessage): ChatMessage {
  return messageOnBlock(document, selectors, message.block) ?? message;
}

function currentKey(block: Element): string {
  return resolveMessageKey(block, readMessageRef(block)?.key ?? "", liveMessageKeys);
}

async function openPost(root: ShadowRoot, site: SiteId, status: PageStatus, selectors: SiteSelectors, message: ChatMessage, generation: number): Promise<void> {
  const opened = currentMessage(selectors, message);
  const peers = readMessages(document, selectors).map((item) => ({ element: item.block, text: item.text, siteMessageId: item.siteId, role: item.role }));
  if (!peers.some((item) => item.element === opened.block)) peers.push({ element: opened.block, text: opened.text, siteMessageId: opened.siteId, role: opened.role });
  const resolved = await resolveBlockKey(site, status, opened.block, opened.siteId, opened.text, opened.role, peers);
  const messageKey = resolved.messageKey;
  const previewedText = opened.text;
  const result = (await chrome.runtime.sendMessage({
    type: "preview-post",
    messageKey,
    site,
    path: location.pathname,
    index: message.index,
    role: message.role,
    text: opened.text,
    url: location.href,
    siteMessageId: opened.siteId,
  })) as {
    ok?: boolean;
    state?: string;
    prefill?: string;
    agent?: string;
    room?: string;
    already?: { at: number } | null;
    queuedAt?: number | null;
    failReason?: "" | "rejected" | "forbidden" | "conflict";
  };
  if (result.state === "queued" || result.state === "failed" || result.state === "expired" || result.already) {
    rememberJob(opened.block, messageKey);
    liveMessageKeys.add(messageKey);
  }
  if (result.state === "queued") {
    openWaiting(root, result.room || status.room, opened.block, result.queuedAt ?? Date.now());
    return;
  }
  if (generation === 0 && result.state === "failed") {
    const reason = result.failReason === "forbidden" || result.failReason === "conflict" ? result.failReason : "rejected";
    openFailed(root, result.room || status.room, opened.block, reason, reason === "conflict" ? () => void openPost(root, site, status, selectors, message, 1) : undefined);
    return;
  }
  if (result.state === "expired") {
    openExpired(root, site, status, selectors, message);
    return;
  }
  if (result.already && generation === 0) {
    const pop = popover(root, "Already posted", "below");
    const when = formatClock(new Date(result.already.at));
    pop.body.append(hint(alreadyPostedBody(result.room || status.room, when)));
    pop.footer.append(
      smallButton("Close", false, () => pop.close()),
      smallButton("Post again…", false, () => {
        pop.close();
        void openPost(root, site, status, selectors, message, generation + 1);
      }),
    );
    return;
  }
  if (result.state === "signedout") {
    const pop = popover(root, "Post to room", "below");
    pop.body.append(banner("err", "alert", "You’re signed out", "Sign in to post. Nothing was sent."));
    pop.footer.append(smallButton("Close", false, () => pop.close()), smallButton("Sign in", true, () => void chrome.runtime.sendMessage({ type: "sign-in" })));
    return;
  }
  const pop = popover(root, `Post to ${result.room || status.room}`, "below");
  const who = document.createElement("div");
  who.className = "hint";
  who.append("Posting as ", bold(result.agent || status.agent || "—"), " to ", bold(result.room || status.room || "—"), " · marked “via extension”");
  const area = document.createElement("textarea");
  area.className = "ta";
  area.setAttribute("aria-label", "Text to post");
  area.value = result.prefill ?? "";
  const row = document.createElement("div");
  row.className = "hint";
  row.style.display = "flex";
  row.style.justifyContent = "space-between";
  const help = document.createElement("span");
  help.textContent = "Edit it if you like. Only this text is sent.";
  const count = document.createElement("span");
  const refreshCount = () => {
    const over = area.value.length > POST_CAP;
    count.textContent = `${area.value.length.toLocaleString("en-US")} / ${POST_CAP.toLocaleString("en-US")}`;
    count.className = over ? "hint danger" : "";
    postBtn.disabled = over || area.value.trim().length === 0;
  };
  row.append(help, count);
  pop.body.append(who, area, row);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const keys = document.createElement("span");
  keys.className = "meta";
  keys.innerHTML = mac ? "<kbd>Cmd</kbd>+<kbd>Enter</kbd> to post" : "<kbd>Ctrl</kbd>+<kbd>Enter</kbd> to post";
  const postBtn = smallButton("Post to room", true, () => void confirm());
  pop.footer.append(keys, smallButton("Cancel", false, () => pop.close()), postBtn);
  refreshCount();
  area.focus();
  area.addEventListener("input", refreshCount);
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !postBtn.disabled) {
      event.preventDefault();
      void confirm();
    }
    if (event.key === "Escape") pop.close();
  });

  let confirming = false;
  async function confirm(): Promise<void> {
    if (confirming) return;
    confirming = true;
    postBtn.disabled = true;
    try {
      const pill = root.querySelector(".pbtn");
      if (pill) {
        pill.setAttribute("disabled", "true");
        pill.setAttribute("aria-busy", "true");
        pill.classList.add("busy");
        pill.replaceChildren(spin(), document.createTextNode("Posting…"));
      }
      const approved = area.value;
      pop.close();
      const fresh = currentMessage(selectors, message);
      if (previewWentStale(previewedText, fresh.text)) {
        confirming = false;
        if (pill) restorePill(pill, status);
        void openPost(root, site, status, selectors, fresh, generation);
        return;
      }
      const confirmKey = currentKey(fresh.block);
      const sent = (await chrome.runtime.sendMessage({
        type: "confirm-post",
        messageKey: confirmKey,
        site,
        path: location.pathname,
        index: fresh.index,
        role: fresh.role,
        raw: fresh.text,
        url: location.href,
        siteMessageId: fresh.siteId,
        approved,
        again: generation > 0,
        pageId,
      })) as { ok?: boolean; kind?: string; reason?: string; jobId?: string };
      if (sent?.kind === "canceled") {
        if (pill) restorePill(pill, status);
        return;
      }
      if (sent?.kind === "queued") {
        rememberJob(fresh.block, confirmKey);
        liveMessageKeys.add(confirmKey);
        paintWaiting(pill);
        showWaitingToast(root, result.room || status.room, sent.jobId || confirmKey);
        void refreshPill();
        return;
      }
      if (sent?.kind === "failed") {
        rememberJob(fresh.block, confirmKey);
        liveMessageKeys.add(confirmKey);
        const reason = sent.reason === "forbidden" ? "forbidden" : sent.reason === "conflict" ? "conflict" : "rejected";
        const room = result.room || status.room;
        paintFailed(pill, false);
        if (reason === "forbidden") toast(root, roomRejected(room), { icon: "none" });
        else if (reason === "rejected") toast(root, POST_COPY.tokenRejected, { icon: "none" });
        openFailed(root, room, fresh.block, reason, reason === "conflict" ? () => void openPost(root, site, status, selectors, fresh, 1) : undefined);
        void refreshPill();
        return;
      }
      if (sent?.kind === "expired") {
        paintFailed(pill, true);
        toast(root, POST_COPY.expiredBody, { icon: "none" });
        openExpired(root, site, status, selectors, message);
        void refreshPill();
        return;
      }
      if (!sent?.ok) {
        const again = popover(root, `Post to ${result.room || status.room}`, "below");
        again.body.append(banner("err", "alert", "Couldn’t post", "Can’t reach ctxlayer. Nothing was sent. Your text is kept."));
        const kept = document.createElement("textarea");
        kept.className = "ta";
        kept.value = approved;
        again.body.append(kept);
        again.footer.append(
          smallButton("Cancel", false, () => again.close()),
          smallButton("Try again", true, () => {
            area.value = kept.value;
            again.close();
            void confirm();
          }),
        );
        if (pill) restorePill(pill, status);
        return;
      }
      rememberJob(fresh.block, confirmKey);
      liveMessageKeys.add(confirmKey);
      if (pill) {
        const when = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
        pill.removeAttribute("disabled");
        pill.classList.remove("busy");
        pill.classList.add("done");
        pill.replaceChildren(checkIcon(), document.createTextNode(`Posted ${when}`));
      }
      toast(root, postedToast(result.room || status.room));
      void refreshPill();
    } finally {
      confirming = false;
    }
  }
}

async function openSelection(site: SiteId, status: PageStatus, selectors: SiteSelectors, text: string, hosts: Map<string, HTMLElement>): Promise<void> {
  let host = hosts.get("selection");
  if (!host) {
    host = makeHost("selection");
    host.className = "layer fallback";
    document.body.append(host);
    hosts.set("selection", host);
  }
  const block = document.createElement("span");
  const message: ChatMessage = {
    role: "user",
    text,
    index: -1,
    order: 0,
    block,
    actionRow: null,
    siteId: null,
  };
  await openPost(host.shadowRoot!, site, status, selectors, message, 0);
}

function restorePill(pill: Element | null, status: PageStatus): void {
  if (!pill) return;
  clearPostingPill(pill);
  pill.replaceChildren(upIcon(), document.createTextNode("Post to room"));
  pill.setAttribute("aria-label", `Post this message to ${status.room || "the room"}`);
}

function makeHost(id: string): HTMLElement {
  const host = document.createElement("span");
  host.dataset.ctxlayerHost = id;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = css;
  root.append(style);
  return host;
}

function themeHost(host: HTMLElement, box: HTMLElement | null): void {
  if (!host.shadowRoot) return;
  const color = box ? getComputedStyle(box).backgroundColor : "";
  host.dataset.theme = themeFromBackground(color);
}

function button(parent: ParentNode, className: string, kids: (Node | string)[], label: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = className;
  node.setAttribute("aria-haspopup", "dialog");
  node.setAttribute("aria-expanded", "false");
  node.setAttribute("aria-label", label);
  for (const kid of kids) node.append(typeof kid === "string" ? document.createTextNode(kid) : kid);
  parent.append(node);
  return node;
}

function popover(root: ShadowRoot, title: string, prefer: "above" | "below" = "above"): { body: HTMLElement; footer: HTMLElement; title: HTMLElement; close: () => void; onClose: (fn: () => void) => void } {
  root.querySelector(".pop")?.remove();
  const pop = document.createElement("div");
  const host = root.host instanceof HTMLElement ? root.host.getBoundingClientRect() : { top: 0, bottom: 0 };
  const side = popoverPlacement({
    prefer,
    top: host.top,
    bottom: host.bottom,
    viewportHeight: window.innerHeight || 800,
  });
  pop.className = `pop ${side}`;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-labelledby", "ctx-pop-title");
  const hd = document.createElement("div");
  hd.className = "hd";
  const b = document.createElement("b");
  b.id = "ctx-pop-title";
  b.textContent = title;
  const x = document.createElement("button");
  x.type = "button";
  x.className = "x";
  x.setAttribute("aria-label", "Close");
  x.textContent = "×";
  hd.append(b, x);
  const body = document.createElement("div");
  body.className = "bd";
  const footer = document.createElement("div");
  footer.className = "ft";
  pop.append(hd, body, footer);
  root.append(pop);
  const pill = root.querySelector("button");
  pill?.setAttribute("aria-expanded", "true");
  const after: Array<() => void> = [];
  const close = () => {
    for (const fn of after) fn();
    pop.remove();
    pill?.setAttribute("aria-expanded", "false");
  };
  x.addEventListener("click", close);
  return { body, footer, title: b, close, onClose: (fn) => after.push(fn) };
}

function previewBox(draft: InsertDraft): HTMLElement {
  const box = document.createElement("div");
  box.className = "pv";
  box.tabIndex = 0;
  box.setAttribute("aria-label", "Preview of text to insert");
  box.textContent = draft.text;
  return box;
}

function banner(tone: string, role: string, title: string, body: string): HTMLElement {
  const node = document.createElement("div");
  node.className = `banner ${tone}`.trim();
  if (role) node.setAttribute("role", role);
  const b = document.createElement("b");
  b.textContent = title;
  node.append(b, document.createTextNode(body));
  return node;
}

function hint(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "hint";
  node.textContent = text;
  return node;
}

function hintSpin(text: string): HTMLElement {
  const node = hint("");
  node.append(spin(), document.createTextNode(` ${text}`));
  return node;
}

function skeleton(): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "pv";
  wrap.setAttribute("aria-busy", "true");
  for (const width of ["90%", "75%", "82%"]) {
    const line = document.createElement("div");
    line.className = "skel";
    line.style.width = width;
    line.style.margin = "6px 0";
    wrap.append(line);
  }
  return wrap;
}

function spin(): HTMLElement {
  const node = document.createElement("span");
  node.className = "spin";
  return node;
}

function smallButton(label: string, primary = false, onClick?: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = primary ? "btn small primary" : "btn small";
  node.textContent = label;
  if (onClick) node.addEventListener("click", onClick);
  return node;
}

function bold(text: string): HTMLElement {
  const node = document.createElement("b");
  node.style.color = "var(--text)";
  node.textContent = text || "—";
  return node;
}

function paintWaiting(pill: Element | null): void {
  if (!(pill instanceof HTMLElement)) return;
  pill.removeAttribute("disabled");
  pill.classList.remove("busy", "done", "danger");
  pill.classList.add("warn");
  pill.replaceChildren(document.createTextNode(POST_COPY.waitingPill));
}

function paintFailed(pill: Element | null, expired: boolean): void {
  if (!(pill instanceof HTMLElement)) return;
  const root = pill.getRootNode();
  if (root instanceof ShadowRoot) root.querySelector(".toast")?.remove();
  pill.removeAttribute("disabled");
  pill.classList.remove("busy", "done", "warn");
  pill.classList.add("danger");
  pill.replaceChildren(document.createTextNode(expired ? POST_COPY.expiredPill : POST_COPY.failedPill));
}

function paintTrackedPill(pill: Element, tracked: TrackedPost | undefined): void {
  if (!tracked) return;
  if (tracked.status === "waiting") paintWaiting(pill);
  else if (tracked.status === "posted") paintPosted(pill, tracked.postedAt ?? tracked.queuedAt);
  else paintFailed(pill, tracked.status === "expired");
}

function paintPosted(pill: Element | null, at: number | null | undefined): void {
  if (!(pill instanceof HTMLElement) || at == null) return;
  pill.classList.remove("warn", "danger", "busy");
  pill.classList.add("done");
  const when = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  pill.replaceChildren(checkIcon(), document.createTextNode(`Posted ${when}`));
}

function openWaiting(root: ShadowRoot, room: string, block: Element, queuedAt: number): void {
  const pop = popover(root, POST_COPY.waitingTitle, "below");
  pop.body.append(hint(waitingBody(room, formatClock(new Date(queuedAt)))));
  const pill = root.querySelector(".pbtn");
  const openedKey = currentKey(block);
  pop.footer.append(
    smallButton(POST_COPY.cancelPost, false, () => {
      pop.close();
      if (currentKey(block) !== openedKey) {
        void refreshPill();
        return;
      }
      void cancelQueued(root, openedKey, pill, room);
    }),
    smallButton(POST_COPY.keepWaiting, true, () => pop.close()),
  );
}

function openFailed(root: ShadowRoot, room: string, block: Element, reason: "rejected" | "forbidden" | "conflict", again?: () => void): void {
  const pop = popover(root, POST_COPY.failedPill, "below");
  if (reason === "conflict") pop.body.append(hint(conflictBody(room)));
  else pop.body.append(hint(reason === "forbidden" ? roomRejected(room) : POST_COPY.tokenRejected));
  const pill = root.querySelector(".pbtn");
  pop.footer.append(
    smallButton(POST_COPY.cancelPost, false, () => {
      pop.close();
      void cancelQueued(root, currentKey(block), pill, room);
    }),
  );
  if (reason === "conflict") {
    pop.footer.append(smallButton(POST_COPY.postAgain, true, () => {
      pop.close();
      again?.();
    }));
  } else {
    pop.footer.append(
      smallButton(POST_COPY.tryAgain, true, () => {
        pop.close();
        void retryQueued(root, currentKey(block), pill, room);
      }),
    );
  }
}

function openExpired(root: ShadowRoot, site: SiteId, status: PageStatus, selectors: SiteSelectors, message: ChatMessage): void {
  const pop = popover(root, POST_COPY.expiredPill, "below");
  pop.body.append(hint(POST_COPY.expiredBody));
  const pill = root.querySelector(".pbtn");
  pop.footer.append(
    smallButton(POST_COPY.close, false, () => {
      pop.close();
      void chrome.runtime.sendMessage({ type: "cancel-post", messageKey: currentKey(message.block) });
      restorePill(pill, status);
    }),
    smallButton(POST_COPY.postAgain, false, () => {
      pop.close();
      void openPost(root, site, status, selectors, message, 1);
    }),
  );
}

async function cancelQueued(root: ShadowRoot, key: string, pill: Element | null, room = ""): Promise<void> {
  root.querySelector(".pop")?.remove();
  root.querySelector("button")?.setAttribute("aria-expanded", "false");
  const result = (await chrome.runtime.sendMessage({ type: "cancel-post", messageKey: key })) as { kind?: string; at?: number | null };
  if (result?.kind === "not_found") {
    await refreshPill();
    return;
  }
  if (result?.kind === "already_posted") {
    paintPosted(pill, result.at);
    toast(root, tooLateToCancel(room || "the room"));
    return;
  }
  liveMessageKeys.delete(key);
  restorePill(pill, { room: "" } as PageStatus);
  toast(root, POST_COPY.canceledToast, { icon: "none" });
}

async function retryQueued(root: ShadowRoot, key: string, pill: Element | null, room: string): Promise<void> {
  const sent = (await chrome.runtime.sendMessage({ type: "retry-post", messageKey: key })) as { kind?: string };
  if (sent?.kind === "posted") {
    if (pill instanceof HTMLElement) {
      pill.classList.remove("warn", "danger", "busy");
      pill.classList.add("done");
      const when = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      pill.replaceChildren(checkIcon(), document.createTextNode(`Posted ${when}`));
    }
    toast(root, postedToast(room));
    return;
  }
  if (sent?.kind === "queued") paintWaiting(pill);
  else paintFailed(pill, false);
}

function applyFlush(site: SiteId, status: PageStatus, hosts: Map<string, HTMLElement>, message: { sent?: { messageKey?: string; site: string; at: number; room: string }[]; expired?: { messageKey?: string; site: string }[]; failed?: { messageKey?: string; site: string } | null }): void {
  const pillFor = (messageKey?: string) => {
    if (!messageKey) return null;
    for (const host of hosts.values()) {
      if (host.dataset.ctxKey === messageKey) return host.shadowRoot?.querySelector(".pbtn") ?? null;
    }
    return null;
  };
  const sent = (message.sent ?? []).filter((item) => item.site === site);
  for (const item of sent) {
    const pill = pillFor(item.messageKey);
    if (pill instanceof HTMLElement) {
      pill.classList.remove("warn", "danger", "busy");
      pill.classList.add("done");
      const when = new Date(item.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      pill.replaceChildren(checkIcon(), document.createTextNode(`Posted ${when}`));
    }
  }
  for (const item of message.expired ?? []) {
    if (item.site !== site) continue;
    paintFailed(pillFor(item.messageKey), true);
  }
  if (message.failed && message.failed.site === site) {
    const pill = pillFor(message.failed.messageKey);
    paintFailed(pill, false);
    const root = pill?.getRootNode();
    if (root instanceof ShadowRoot) root.querySelector(".toast")?.remove();
  }
  if (sent.length) {
    const root = pillFor(sent[0].messageKey)?.getRootNode();
    if (root instanceof ShadowRoot) toast(root, batchPostedToast(sent[0].room || status.room, sent.length), { icon: "check" });
  }
}

function showWaitingToast(root: ShadowRoot, room: string, jobId: string): void {
  const pill = root.querySelector(".pbtn");
  toast(root, waitingToast(room), {
    icon: "none",
    action: { label: POST_COPY.cancelPost, onClick: () => void cancelQueued(root, jobId, pill, room) },
  });
}

function toast(root: ShadowRoot, text: string, extra?: { icon?: "check" | "none"; action?: { label: string; onClick: () => void }; undo?: () => void } | (() => void)): void {
  const options = typeof extra === "function" ? { undo: extra } : extra;
  root.querySelector(".toast")?.remove();
  const node = document.createElement("div");
  node.className = "toast";
  node.setAttribute("role", "status");
  if (options?.icon !== "none") node.append(checkIcon());
  node.append(document.createTextNode(options?.icon === "none" ? text : ` ${text} `));
  const action = options?.action;
  const undo = options?.undo;
  if (action) {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "link";
    link.textContent = action.label;
    link.addEventListener("click", () => {
      action.onClick();
      node.remove();
    });
    node.append(link);
  }
  if (undo) {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "link";
    link.textContent = "Undo";
    link.addEventListener("click", () => {
      undo();
      node.remove();
    });
    node.append(link);
  }
  root.append(node);
  window.setTimeout(() => node.remove(), 8000);
}

function cornersHitSite(pill: { top: number; left: number; width: number; height: number }, host: HTMLElement): boolean {
  const points = [
    [pill.left + 1, pill.top + 1],
    [pill.left + pill.width - 1, pill.top + 1],
    [pill.left + 1, pill.top + pill.height - 1],
    [pill.left + pill.width - 1, pill.top + pill.height - 1],
  ];
  return points.some(([x, y]) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || host.contains(hit) || hit === host) return false;
    return hit instanceof HTMLButtonElement || hit instanceof HTMLAnchorElement || hit instanceof HTMLTextAreaElement || hit instanceof HTMLInputElement || hit.getAttribute("role") === "button";
  });
}

function toBox(rect: DOMRect): Box {
  return { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
}
