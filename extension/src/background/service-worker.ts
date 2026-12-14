import { CtxApi } from "../api/client";
import { OAUTH } from "../api/routes";
import { cancelQueuedJob, flushPostJobs, loadInsertPreview, postPrefill, sendApprovedPost, settleReportedPost } from "./actions";
import { withQueueLock } from "../posts/lock";
import { liveJob, loggedJobId, messageKeyOf, messageSurface, PostStore, serverBase } from "../posts/store";
import { FRESH_DISMISS_MS, freshChatKey, freshDismissed, freshSeedText, newChatUrl, seedUsable, type PendingSeed } from "../domain/fresh-chat";
import { saveChatKey } from "../domain/save-turn";
import { messageRole } from "../domain/external-id";
import { formatClock } from "../domain/format";
import { flushWhenOnline, RawStore } from "../raw/client";
import { probeServer } from "../domain/connection";
import { normalizeRoomName, orderedRooms, rememberRoom, validateRoomName } from "../domain/rooms";
import { displayedSites, siteSwitchOn, withSite, type SiteCheckState } from "../domain/sites";
import { RawQueue } from "../raw/queue";
import { publicError } from "../shared/errors";
import {
  applySelectorOverrides,
  mergeSettings,
  POSTED_KEY,
  prunePosted,
  SELECTOR_KEY,
  STORAGE_KEY,
  type PostedRecord,
} from "../shared/settings";
import { SITE_HOST, type Settings, type SiteId, type SiteSelectors } from "../shared/types";
import { claudeSelectors } from "../adapters/claude";
import { chatgptSelectors } from "../adapters/chatgpt";
import { grokSelectors } from "../adapters/grok";

const ALARM = "ctxlayer-has-new";
let online = false;
const ROOMS_KEY = "ctxlayer.rooms";
const SITE_CHECK_KEY = "ctxlayer.siteChecks";
const BASE_SELECTORS: Record<SiteId, SiteSelectors> = {
  claude: claudeSelectors,
  chatgpt: chatgptSelectors,
  grok: grokSelectors,
};

chrome.runtime.onInstalled.addListener(() => void ensureAlarm());
chrome.runtime.onStartup.addListener(() => void ensureAlarm());
void ensureAlarm();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void refreshConnection();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "insert-room-context") void tellActive({ type: "open-insert" });
});

chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({
    id: "post-selection",
    title: "Post selection to ctxlayer room",
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "post-selection" || !info.selectionText || tab?.id == null) return;
  void chrome.tabs.sendMessage(tab.id, { type: "open-selection", text: info.selectionText });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handle(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: publicError(error) }));
  return true;
});

async function handle(message: Record<string, unknown>, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (message.type) {
    case "get-popup":
      return getPopup(String(message.url ?? ""));
    case "get-options":
      return getOptions();
    case "set-room":
      return setRoom(String(message.room ?? ""));
    case "check-room":
      return checkRoom(String(message.name ?? ""));
    case "set-cap": {
      const cap = Number(message.cap);
      return update(async (settings) => {
        if (cap === 1000 || cap === 2000 || cap === 4000) settings.cap = cap;
      });
    }
    case "set-autosave":
      return update(async (settings) => {
        if (message.on === true) {
          if (!settings.saveEveryTurnConfirmed && message.confirm !== true) return;
          settings.saveEveryTurn = true;
          settings.saveEveryTurnConfirmed = true;
          settings.saveEveryTurnSince = Date.now();
          return;
        }
        settings.saveEveryTurn = false;
      });
    case "set-site":
      return setSite(message.site as SiteId, message.on === true);
    case "set-site-host":
      return setSite(siteFromHost(String(message.host ?? "")), message.on === true);
    case "sign-in":
      return signIn();
    case "pair":
      return pair(String(message.credential ?? ""));
    case "sign-out":
    case "remove-key":
      return update(async (settings) => {
        settings.credential = "";
        settings.agent = "";
        settings.checkedAt = null;
      });
    case "save-connection":
      return saveConnection(String(message.url ?? ""), String(message.token ?? ""), String(message.room ?? ""));
    case "remove-all":
      await withQueueLock(async () => {
        await chrome.storage.local.clear();
      });
      await deleteQueue();
      await setBadge(true, false);
      return { ok: true };
    case "refresh-rooms":
      return refreshRooms();
    case "page-status":
      return pageStatus(message.site as SiteId, sender.tab?.url ?? "");
    case "preview-fresh":
      return previewFresh();
    case "open-fresh":
      return openFresh(message.site as SiteId, String(message.room ?? ""), String(message.text ?? ""));
    case "claim-seed":
      return claimSeed(message.site as SiteId, sender.tab?.id);
    case "set-save-pause":
      return setSavePause(String(message.site ?? ""), String(message.path ?? ""), message.paused === true);
    case "save-turn":
      return saveTurn(message);
    case "set-fresh-offer":
      return update(async (settings) => {
        settings.offerFreshChat = message.on === true;
      });
    case "reset-fresh-dismissed":
      await chrome.storage.local.set({ [FRESH_KEY]: {} });
      return { ok: true };
    case "dismiss-fresh":
      return dismissFresh(String(message.site ?? ""), String(message.path ?? ""));
    case "undismiss-fresh":
      return undismissFresh(String(message.site ?? ""), String(message.path ?? ""));
    case "turn-off-fresh":
      return update(async (settings) => {
        settings.offerFreshChat = false;
      });
    case "undo-turn-off-fresh":
      return update(async (settings) => {
        settings.offerFreshChat = true;
      });
    case "preview-insert":
      return previewInsert();
    case "preview-post":
      return previewPost(message);
    case "confirm-post":
      return confirmPost(message);
    case "rekey-posts":
      return {
        ok: true,
        moved: await posts().rekey({
          site: String(message.site ?? ""),
          fromPath: String(message.fromPath ?? ""),
          toPath: String(message.toPath ?? ""),
          pageId: String(message.pageId ?? ""),
        }),
      };
    case "cancel-post":
      return cancelPost(String(message.messageKey ?? message.key ?? ""));
    case "retry-post":
      return retryPost(String(message.messageKey ?? message.key ?? ""));
    default:
      return { ok: false, error: "failed" };
  }
  void sender;
}

async function getPopup(url: string): Promise<Record<string, unknown>> {
  const settings = await refreshConnection();
  if (settings.credential) await refreshRooms();
  const localRooms = await readRooms();
  const rooms = orderedRooms({ current: settings.thread, recent: settings.recentRooms, local: localRooms });
  let host = "";
  try {
    host = url ? new URL(url).hostname : "";
  } catch {
    host = "";
  }
  const site = siteFromHost(host);
  const reachable = online;
  let kind = "default";
  if (!settings.credential) kind = "signedout";
  else if (!settings.serverUrl || !reachable) kind = "unreachable";
  else if (!site) kind = "unsupported";
  else if (!siteSwitchOn(settings.sites[site], await sitePermitted(site))) kind = "siteoff";
  else if (!settings.thread) kind = "empty";
  else if (await composerMissing()) kind = "dom";
  let previewText = "";
  if (kind === "dom" || kind === "default") {
    const preview = await loadInsertPreview(api(settings), settings, new Date());
    previewText = preview.draft?.text ?? "";
    if (preview.state === "unreachable" && kind === "default") kind = "unreachable";
  }
  const waitingPosts = (await posts().waiting()).map((job) => ({
    key: job.messageKey || job.key,
    preview: job.summary.slice(0, 60),
    site: job.site,
    at: job.enqueuedAt,
    room: job.thread,
  }));
  return {
    kind,
    room: settings.thread,
    rooms,
    agent: settings.agent,
    host,
    updatedLabel: settings.checkedAt ? formatClock(new Date(settings.checkedAt)) : "",
    lastConnectedLabel: settings.lastConnectedAt ? formatClock(new Date(settings.lastConnectedAt)) : "",
    previewText,
    waitingCount: waitingPosts.length,
    waitingPosts,
    saveEveryTurn: settings.saveEveryTurn && kind !== "signedout" && kind !== "unreachable",
    savePaused: site ? (await readBag(PAUSE_KEY))[saveChatKey(site, pathOf(url))] === 1 : false,
    siteOn: site ? siteSwitchOn(settings.sites[site], await sitePermitted(site)) : false,
  };
}

async function getOptions(): Promise<Record<string, unknown>> {
  const settings = await load();
  const signedIn = Boolean(settings.credential);
  let roomsState: string = signedIn ? "loading" : "signedout";
  let localRooms = await readRooms();
  if (signedIn) {
    const refreshed = await refreshRooms();
    localRooms = refreshed.rooms;
    roomsState = refreshed.state;
  }
  const rooms = orderedRooms({ current: settings.thread, recent: settings.recentRooms, local: localRooms });
  const permitted = {
    claude: await sitePermitted("claude"),
    chatgpt: await sitePermitted("chatgpt"),
    grok: await sitePermitted("grok"),
  };
  const sites = displayedSites(settings.sites, permitted);
  const checks = {
    claude: await siteCheck("claude", sites.claude),
    chatgpt: await siteCheck("chatgpt", sites.chatgpt),
    grok: await siteCheck("grok", sites.grok),
  };
  return {
    signedIn,
    connected: Boolean(settings.credential),
    serverUrl: settings.serverUrl,
    tokenLast4: settings.credential ? settings.credential.slice(-4) : "",
    checkedAt: settings.checkedAt,
    agent: settings.agent,
    room: settings.thread,
    rooms,
    localRooms,
    recentRooms: settings.recentRooms,
    roomsState,
    roomsReachable: roomsState !== "error",
    sites,
    checks,
    cap: settings.cap,
    autoSave: false,
    saveEveryTurn: settings.saveEveryTurn,
    saveEveryTurnConfirmed: settings.saveEveryTurnConfirmed,
    offerFreshChat: settings.offerFreshChat,
    freshDismissedCount: Object.values(await readBag(FRESH_KEY)).filter((until) => freshDismissed(until, Date.now())).length,
    privacyUrl: "",
    appUrl: "",
  };
}

function pathOf(url: string): string {
  try {
    return url ? new URL(url).pathname : "/";
  } catch {
    return "/";
  }
}

async function readBag(key: string): Promise<Record<string, number>> {
  const bag = await chrome.storage.local.get(key);
  const value = bag[key];
  return value && typeof value === "object" ? (value as Record<string, number>) : {};
}

async function previewFresh(): Promise<Record<string, unknown>> {
  const settings = await load();
  const preview = await loadInsertPreview(api(settings), settings, new Date());
  if (preview.state === "empty" || preview.state === "no-room") return { state: "empty" };
  if (preview.state !== "preview" || !preview.draft) return { state: "unreachable" };
  const seeded = freshSeedText({
    room: settings.thread,
    timeLabel: formatClock(new Date()),
    summary: preview.draft.summary,
    messages: preview.draft.messages,
  });
  return { state: "preview", ...seeded };
}

async function openFresh(site: SiteId, room: string, text: string): Promise<{ ok: boolean }> {
  const seed: PendingSeed = { id: crypto.randomUUID(), site, room, text, created: Date.now() };
  try {
    await chrome.storage.session.set({ [SEED_KEY]: seed });
    const tab = await chrome.tabs.create({ url: newChatUrl(site), active: true });
    if (tab.id == null) return { ok: false };
    seed.tabId = tab.id;
    await chrome.storage.session.set({ [SEED_KEY]: seed });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function claimSeed(site: SiteId, tabId: number | undefined): Promise<PendingSeed | null> {
  const bag = await chrome.storage.session.get(SEED_KEY);
  const seed = bag[SEED_KEY] as PendingSeed | undefined;
  if (!seed || seed.site !== site || !seedUsable(seed, Date.now(), tabId)) return null;
  await chrome.storage.session.remove(SEED_KEY);
  return seed;
}

async function setSavePause(site: string, path: string, paused: boolean): Promise<{ ok: boolean }> {
  const bag = await readBag(PAUSE_KEY);
  const key = saveChatKey(site, path);
  if (paused) bag[key] = 1;
  else delete bag[key];
  await chrome.storage.local.set({ [PAUSE_KEY]: bag });
  return { ok: true };
}

async function saveTurn(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settings = await load();
  if (!settings.saveEveryTurn || !settings.thread) return { ok: false };
  const role = message.role === "user" ? "user" : "assistant";
  const text = String(message.text ?? "");
  const summary = postPrefill(role, text);
  return confirmPost({
    ...message,
    role,
    approved: summary,
    raw: text,
    messageKey: String(message.messageKey ?? ""),
  });
}

async function previewInsert(): Promise<Record<string, unknown>> {
  const settings = await load();
  const preview = await loadInsertPreview(api(settings), settings, new Date());
  if (preview.draft) {
    settings.lastUpdatedAt = Date.now();
    await save(settings);
  }
  return { ok: preview.state !== "unreachable", state: preview.state, room: settings.thread, cap: settings.cap, draft: preview.draft };
}

async function previewPost(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settings = await load();
  if (!settings.credential) return { ok: false, state: "signedout", room: settings.thread };
  const messageKey = messageKeyFrom(message);
  const state = await posts().load();
  const job = liveJob(state, messageKey) ?? state.jobs.find((item) => messageKeyOf(item) === messageKey && item.status === "expired") ?? null;
  const posted = await readPosted();
  const named = messageSurface(state, messageKey);
  const surface = named === "posted" || posted[messageKey] ? "already" : named === "default" ? "preview" : named;
  return {
    ok: true,
    state: surface === "already" ? "preview" : surface,
    prefill: postPrefill(String(message.role ?? "assistant"), String(message.text ?? "")),
    messageKey,
    agent: settings.agent,
    room: settings.thread,
    already: surface === "already" && posted[messageKey] ? { at: posted[messageKey].at } : null,
    queuedAt: job?.status === "waiting" ? job.enqueuedAt : null,
    failReason: job?.failReason ?? "",
    summary: job?.summary ?? "",
  };
}

async function confirmPost(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settings = await load();
  let role: "user" | "assistant";
  try {
    role = messageRole(message.role);
  } catch {
    return { ok: false, error: "missing role" };
  }
  const raw = String(message.raw ?? "");
  const messageKey = messageKeyFrom(message);
  try {
    const result = await sendApprovedPost(
      settings,
      {
        raw,
        approved: String(message.approved ?? ""),
        role,
        extId: "",
        externalId: messageKey,
        messageKey,
        again: message.again === true,
        pageId: typeof message.pageId === "string" ? message.pageId : undefined,
        site: String(message.site ?? ""),
        path: String(message.path ?? ""),
        index: Number(message.index ?? 0),
        generation: 0,
      },
      { api: api(settings), raw: rawStore(settings), posts: posts() },
    );
    const logged = await posts().load();
    const jobId = loggedJobId(logged, messageKey);
    if (result.kind === "posted") {
      if (result.at != null) await rememberPost(message, raw, messageKey, result.at);
      return { kind: "posted", ok: true, duplicate: result.duplicate, jobId };
    }
    if (result.kind === "canceled") return { kind: "canceled", ok: false, jobId };
    return { kind: result.kind, ok: false, jobId, reason: result.kind === "failed" ? result.reason : "" };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

async function dismissFresh(site: string, path: string): Promise<{ ok: true; until: number }> {
  const bag = await readBag(FRESH_KEY);
  const until = Date.now() + FRESH_DISMISS_MS;
  bag[freshChatKey(site, path)] = until;
  await chrome.storage.local.set({ [FRESH_KEY]: bag });
  return { ok: true, until };
}

async function undismissFresh(site: string, path: string): Promise<{ ok: true }> {
  const bag = await readBag(FRESH_KEY);
  delete bag[freshChatKey(site, path)];
  await chrome.storage.local.set({ [FRESH_KEY]: bag });
  return { ok: true };
}

const FRESH_KEY = "ctxlayer.freshDismissed";
const PAUSE_KEY = "ctxlayer.savePaused";
const SEED_KEY = "ctxlayer.freshSeed";

async function pageStatus(site: SiteId, url = ""): Promise<Record<string, unknown>> {
  const settings = await load();
  const overrides = await readSelectorOverrides();
  let path = "/";
  try {
    path = url ? new URL(url).pathname : "/";
  } catch {
    path = "/";
  }
  const key = freshChatKey(site, path);
  const dismissed = freshDismissed((await readBag(FRESH_KEY))[key], Date.now());
  const paused = (await readBag(PAUSE_KEY))[key] === 1;
  let freshContext = false;
  if (settings.credential && settings.thread && settings.offerFreshChat) {
    const preview = await loadInsertPreview(api(settings), settings, new Date());
    freshContext = preview.state === "preview";
  }
  return {
    enabled: Boolean(settings.credential && settings.sites[site] && settings.thread),
    room: settings.thread,
    agent: settings.agent,
    autoSave: false,
    saveEveryTurn: settings.saveEveryTurn,
    saveEveryTurnSince: settings.saveEveryTurnSince,
    savePaused: paused,
    offerFreshChat: settings.offerFreshChat,
    freshDismissed: dismissed,
    freshContext,
    reachable: online,
    cap: settings.cap,
    selectors: applySelectorOverrides(BASE_SELECTORS[site], overrides[site]),
    posts: [
      ...(await posts().list()).filter((job) => job.site === site).map((job) => ({
        messageKey: job.messageKey || job.key,
        jobId: job.key,
        role: job.role,
        raw: job.raw,
        index: job.index,
        path: job.path,
        status: job.status,
        externalId: job.externalId,
        queuedAt: job.enqueuedAt,
        room: job.thread,
        failReason: job.failReason,
        summary: job.summary,
        postedAt: job.sentAt,
      })),
      ...Object.entries(await readPosted())
        .filter(([, item]) => item.site === site)
        .map(([messageKey, item]) => ({
          messageKey,
          jobId: item.externalId,
          role: item.role ?? "",
          raw: item.raw ?? "",
          index: item.index,
          path: item.path ?? "",
          status: "posted",
          externalId: item.externalId,
          queuedAt: item.at,
          room: "",
          failReason: "",
          summary: "",
          postedAt: item.at,
        })),
    ],
  };
}

async function signIn(): Promise<{ ok: boolean }> {
  const settings = await load();
  if (!settings.serverUrl) return { ok: false };
  try {
    const redirect = chrome.identity.getRedirectURL();
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const url = new URL(settings.serverUrl + OAUTH.authorizePath);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", OAUTH.clientId);
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    const returned = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
    if (!returned) return { ok: false };
    const params = new URL(returned).searchParams;
    if (params.get("state") !== state || !params.get("code")) return { ok: false };
    const tokenRes = await fetch(settings.serverUrl + OAUTH.tokenPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: params.get("code"),
        redirect_uri: redirect,
        client_id: OAUTH.clientId,
        code_verifier: verifier,
      }),
    });
    if (!tokenRes.ok) return { ok: false };
    const body = (await tokenRes.json()) as { access_token?: unknown };
    if (typeof body.access_token !== "string" || !body.access_token) return { ok: false };
    settings.credential = body.access_token;
    await save(settings);
    await refreshConnection();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function pair(credential: string): Promise<{ ok: boolean }> {
  if (!credential.trim()) return { ok: false };
  const settings = await load();
  settings.credential = credential.trim();
  await save(settings);
  await refreshConnection();
  return { ok: true };
}

async function setSite(site: SiteId | null, on: boolean): Promise<{ ok: boolean }> {
  if (!site) return { ok: false };
  await update(async (settings) => {
    settings.sites = withSite(settings.sites, site, on);
  });
  const tabs = await chrome.tabs.query({ url: `https://${SITE_HOST[site]}/*` });
  await Promise.all(tabs.map(async (tab) => {
    if (tab.id == null) return;
    if (!on) {
      await chrome.tabs.sendMessage(tab.id, { type: "disable" }).catch(() => undefined);
      return;
    }
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "enable" });
    } catch {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [`content-${site}.js`] }).catch(() => undefined);
    }
  }));
  return { ok: true };
}

async function saveConnection(url: string, token: string, room: string): Promise<Record<string, unknown>> {
  const settings = await load();
  const credential = token || settings.credential;
  if (!credential) return { state: "rejected" };
  const result = await probeServer({ url, token: credential, room });
  if (result.state !== "connected") return result;
  settings.serverUrl = serverBase(url);
  if (token) settings.credential = token;
  settings.agent = result.agent;
  settings.layerId = result.layerId;
  settings.scope = result.scope;
  settings.checkedAt = result.checkedAt;
  settings.lastConnectedAt = result.checkedAt;
  if (room) settings.thread = room;
  await save(settings);
  online = true;
  await setBadge(false, true);
  await flushWhenOnline(true, () => flushAll(settings));
  return {
    state: result.state,
    agent: result.agent,
    checkedAt: result.checkedAt,
    layerId: result.layerId,
    scope: result.scope,
  };
}

async function refreshConnection(): Promise<Settings> {
  const settings = await load();
  if (!settings.credential) {
    online = false;
    await setBadge(true, false);
    return settings;
  }
  const probe = await probeServer({
    url: settings.serverUrl,
    token: settings.credential,
    room: settings.thread,
  });
  if (probe.state === "connected") {
    online = true;
    settings.agent = probe.agent;
    settings.layerId = probe.layerId;
    settings.scope = probe.scope;
    settings.checkedAt = probe.checkedAt;
    settings.lastConnectedAt = probe.checkedAt;
    await save(settings);
    await setBadge(false, true);
    await flushWhenOnline(true, () => flushAll(settings));
  } else {
    online = false;
    await setBadge(false, false);
  }
  return settings;
}

async function refreshRooms(): Promise<{ rooms: string[]; state: string }> {
  const settings = await load();
  if (!settings.credential) return { rooms: [], state: "signedout" };
  try {
    const rooms = await api(settings).rooms();
    await chrome.storage.local.set({ [ROOMS_KEY]: rooms });
    return { rooms, state: "ready" };
  } catch {
    const rooms = await readRooms();
    return { rooms, state: "error" };
  }
}

async function setRoom(room: string): Promise<{ ok: boolean }> {
  const name = normalizeRoomName(room);
  if (validateRoomName(name)) return { ok: false };
  await update(async (settings) => {
    settings.thread = name;
  });
  return { ok: true };
}

async function checkRoom(room: string): Promise<Record<string, unknown>> {
  const name = normalizeRoomName(room);
  const invalid = validateRoomName(name);
  if (invalid) return { state: "invalid", error: invalid };
  const settings = await load();
  if (!settings.credential) return { state: "rejected" };
  const result = await probeServer({ url: settings.serverUrl, token: settings.credential, room: name });
  if (result.state !== "connected") {
    return result.state === "unreachable" ? { state: result.state, host: result.host, name } : { state: result.state, name };
  }
  settings.thread = name;
  settings.agent = result.agent;
  settings.layerId = result.layerId;
  settings.scope = result.scope;
  settings.recentRooms = rememberRoom(settings.recentRooms, name);
  settings.checkedAt = result.checkedAt;
  settings.lastConnectedAt = result.checkedAt;
  await save(settings);
  return { state: "connected", room: name };
}

async function sitePermitted(site: SiteId): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: [`https://${SITE_HOST[site]}/*`] });
  } catch {
    return false;
  }
}

async function siteCheck(
  site: SiteId,
  on: boolean,
): Promise<{ state: SiteCheckState; at: number | null; fresh: boolean }> {
  if (!on) return { state: "off", at: null, fresh: false };
  const tabs = await chrome.tabs.query({ url: `https://${SITE_HOST[site]}/*` });
  const tab = tabs.find((item) => item.id != null);
  if (tab?.id != null) {
    try {
      const res = (await chrome.tabs.sendMessage(tab.id, { type: "composer-check" })) as { found?: boolean };
      const state: SiteCheckState = res?.found ? "found" : "missing";
      const at = Date.now();
      await rememberSiteCheck(site, state, at);
      return { state, at, fresh: true };
    } catch {
      // The tab is open, but this was not a completed check.
    }
  }
  const prior = (await readSiteChecks())[site];
  if (prior) return { state: prior.state, at: prior.at, fresh: false };
  return { state: "unchecked", at: null, fresh: false };
}

async function readSiteChecks(): Promise<Partial<Record<SiteId, { state: "found" | "missing"; at: number }>>> {
  try {
    const bag = await chrome.storage.session.get(SITE_CHECK_KEY);
    const value = bag[SITE_CHECK_KEY];
    return value && typeof value === "object" ? (value as Partial<Record<SiteId, { state: "found" | "missing"; at: number }>>) : {};
  } catch {
    return {};
  }
}

async function rememberSiteCheck(site: SiteId, state: "found" | "missing", at: number): Promise<void> {
  const all = await readSiteChecks();
  all[site] = { state, at };
  try {
    await chrome.storage.session.set({ [SITE_CHECK_KEY]: all });
  } catch {
    // The check still applies to this response. A later options open asks again.
  }
}

async function composerMissing(): Promise<boolean> {
  const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (tab?.id == null) return false;
  try {
    const res = (await chrome.tabs.sendMessage(tab.id, { type: "composer-check" })) as { found?: boolean };
    return res?.found === false;
  } catch {
    return false;
  }
}

function api(settings: Settings): CtxApi {
  return new CtxApi({ base: settings.serverUrl, token: settings.credential });
}

let sharedPosts: PostStore | undefined;

function posts(): PostStore {
  sharedPosts ??= new PostStore();
  return sharedPosts;
}

function flushAll(settings: Settings): Promise<void> {
  return flushAllOnce(settings);
}

async function flushAllOnce(settings: Settings): Promise<void> {
  await rawStore(settings).flush();
  const report = await flushPostJobs(settings, { api: api(settings), raw: rawStore(settings), posts: posts() });
  for (const job of report.sent) {
    if (job.sentAt == null) continue;
    await rememberPost(
      { site: job.site, path: job.path, index: job.index, generation: 0, role: job.role, messageKey: job.messageKey || job.key },
      job.raw,
      job.externalId,
      job.sentAt,
    );
  }
  await tellAll({
    type: "posts-flushed",
    sent: report.sent.filter((job) => job.sentAt != null).map((job) => ({ messageKey: job.messageKey || job.key, site: job.site, at: job.sentAt, room: job.thread })),
    expired: report.expired.map((job) => ({ messageKey: job.messageKey || job.key, site: job.site })),
    failed: report.failed ? { messageKey: report.failed.messageKey || report.failed.key, site: report.failed.site, reason: report.failed.failReason, room: report.failed.thread } : null,
  });
}

async function cancelPost(key: string): Promise<Record<string, unknown>> {
  const result = await cancelQueuedJob(posts(), key);
  if (result.kind === "already_posted") return { kind: "already_posted", ok: true, at: result.at };
  if (result.kind === "not_found") return { kind: "not_found", ok: false };
  return { kind: "canceled", ok: true };
}

async function retryPost(key: string): Promise<Record<string, unknown>> {
  const store = posts();
  const job = await store.markWaiting(key);
  if (!job) return { kind: "queued", ok: false };
  const settings = await load();
  const report = await flushPostJobs(settings, { api: api(settings), raw: rawStore(settings), posts: store });
  const result = await settleReportedPost(job.key, report, store);
  if (result.kind === "posted") {
    if (result.at != null) await rememberPost({ site: job.site, path: job.path, index: job.index, generation: 0, role: job.role }, job.raw, job.externalId, result.at);
    return { kind: "posted", ok: true };
  }
  if (result.kind === "failed") return { kind: "failed", ok: false, reason: result.reason };
  return { kind: result.kind, ok: false };
}

function rawStore(settings: Settings): RawStore {
  return new RawStore({
    base: settings.serverUrl,
    token: settings.credential,
    queue: new RawQueue(),
  });
}

function messageKeyFrom(message: Record<string, unknown>): string {
  return String(message.messageKey ?? "");
}

async function rememberPost(message: Record<string, unknown>, raw: string, externalId: string, at: number): Promise<void> {
  const baseId = messageKeyFrom(message);
  const posted = await readPosted();
  posted[baseId] = {
    at,
    externalId,
    generation: Number(message.generation ?? 0),
    site: String(message.site ?? ""),
    path: String(message.path ?? ""),
    index: Number(message.index ?? 0),
    role: messageRole(message.role),
    raw,
  };
  await chrome.storage.local.set({ [POSTED_KEY]: prunePosted(posted, Date.now()) });
}

async function load(): Promise<Settings> {
  const bag = await chrome.storage.local.get(STORAGE_KEY);
  const settings = mergeSettings(bag[STORAGE_KEY]);
  if (!settings.deviceId) {
    settings.deviceId = crypto.randomUUID();
    await save(settings);
  }
  return settings;
}

async function save(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: settings });
}

async function update(change: (settings: Settings) => Promise<void>): Promise<{ ok: boolean }> {
  const settings = await load();
  await change(settings);
  await save(settings);
  return { ok: true };
}

async function readRooms(): Promise<string[]> {
  const bag = await chrome.storage.local.get(ROOMS_KEY);
  const rooms = bag[ROOMS_KEY];
  return Array.isArray(rooms) ? rooms.filter((room): room is string => typeof room === "string") : [];
}

async function readPosted(): Promise<Record<string, PostedRecord>> {
  const bag = await chrome.storage.local.get(POSTED_KEY);
  const records = bag[POSTED_KEY];
  if (!records || typeof records !== "object") return {};
  return prunePosted(records as Record<string, PostedRecord>, Date.now());
}

async function readSelectorOverrides(): Promise<Partial<Record<SiteId, Partial<SiteSelectors>>>> {
  const bag = await chrome.storage.local.get(SELECTOR_KEY);
  const value = bag[SELECTOR_KEY];
  return value && typeof value === "object" ? (value as Partial<Record<SiteId, Partial<SiteSelectors>>>) : {};
}

async function setBadge(signedOut: boolean, reachable: boolean): Promise<void> {
  if (signedOut || !reachable) {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#8A4B00" });
  } else {
    await chrome.action.setBadgeText({ text: "" });
  }
}

function ensureAlarm(): void {
  void chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}

async function tellAll(message: unknown): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => (tab.id == null ? null : chrome.tabs.sendMessage(tab.id, message).catch(() => undefined))));
}

async function tellActive(message: unknown): Promise<void> {
  const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (tab?.id != null) await chrome.tabs.sendMessage(tab.id, message).catch(() => undefined);
}

function siteFromHost(host: string): SiteId | null {
  if (host === SITE_HOST.claude) return "claude";
  if (host === SITE_HOST.chatgpt) return "chatgpt";
  if (host === SITE_HOST.grok) return "grok";
  return null;
}

async function deleteQueue(): Promise<void> {
  const drop = (name: string) =>
    new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  await Promise.all([drop("ctxlayer-raw"), drop("ctxlayer-posts")]);
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
