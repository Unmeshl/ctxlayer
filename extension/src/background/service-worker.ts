import { CtxApi } from "../api/client";
import { OAUTH } from "../api/routes";
import { loadInsertPreview, postPrefill, sendApprovedPost } from "./actions";
import { messageExternalId } from "../domain/external-id";
import { formatClock } from "../domain/format";
import { flushWhenOnline, RawStore } from "../raw/client";
import { probeServer } from "../domain/connection";
import { normalizeRoomName, orderedRooms, rememberRoom, validateRoomName } from "../domain/rooms";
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
        settings.autoSave = message.on === true;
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
      await chrome.storage.local.clear();
      await deleteQueue();
      await setBadge(true, false);
      return { ok: true };
    case "refresh-rooms":
      return refreshRooms();
    case "page-status":
      return pageStatus(message.site as SiteId);
    case "preview-insert":
      return previewInsert();
    case "preview-post":
      return previewPost(message);
    case "confirm-post":
      return confirmPost(message);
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
  else if (!settings.sites[site]) kind = "siteoff";
  else if (!settings.thread) kind = "empty";
  else if (await composerMissing()) kind = "dom";
  let previewText = "";
  if (kind === "dom" || kind === "default") {
    const preview = await loadInsertPreview(api(settings), settings, new Date());
    previewText = preview.draft?.text ?? "";
    if (preview.state === "unreachable" && kind === "default") kind = "unreachable";
  }
  return {
    kind,
    room: settings.thread,
    rooms,
    agent: settings.agent,
    host,
    updatedLabel: settings.lastUpdatedAt ? formatClock(new Date(settings.lastUpdatedAt)) : "",
    lastConnectedLabel: settings.lastConnectedAt ? formatClock(new Date(settings.lastConnectedAt)) : "",
    previewText,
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
  const checks = {
    claude: await siteCheck("claude", settings),
    chatgpt: await siteCheck("chatgpt", settings),
    grok: await siteCheck("grok", settings),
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
    sites: settings.sites,
    checks,
    cap: settings.cap,
    autoSave: settings.autoSave,
    privacyUrl: "",
    appUrl: "",
  };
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
  const generation = Number(message.generation ?? 0);
  const externalId = await messageExternalId({
    site: String(message.site ?? ""),
    path: String(message.path ?? ""),
    index: Number(message.index ?? 0),
    text: String(message.text ?? ""),
    generation,
  });
  const baseId = await messageExternalId({
    site: String(message.site ?? ""),
    path: String(message.path ?? ""),
    index: Number(message.index ?? 0),
    text: String(message.text ?? ""),
    generation: 0,
  });
  const posted = await readPosted();
  const already = generation === 0 ? posted[baseId] ?? null : null;
  return {
    ok: true,
    state: "preview",
    prefill: postPrefill(String(message.role ?? "assistant"), String(message.text ?? "")),
    externalId,
    agent: settings.agent,
    room: settings.thread,
    already: already ? { at: already.at } : null,
  };
}

async function confirmPost(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settings = await load();
  const role = message.role === "assistant" ? "assistant" : "user";
  const raw = String(message.raw ?? "");
  const externalId = String(message.externalId ?? "");
  const extId = externalId.slice(0, 24);
  try {
    const result = await sendApprovedPost(
      settings,
      { raw, approved: String(message.approved ?? ""), role, extId, externalId },
      { api: api(settings), raw: rawStore(settings) },
    );
    await rememberPost(message, raw, externalId);
    return { ok: true, duplicate: result.duplicate, queued: result.queued };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

async function pageStatus(site: SiteId): Promise<Record<string, unknown>> {
  const settings = await load();
  const overrides = await readSelectorOverrides();
  return {
    enabled: Boolean(settings.credential && settings.sites[site] && settings.thread),
    room: settings.thread,
    agent: settings.agent,
    autoSave: settings.autoSave,
    cap: settings.cap,
    selectors: applySelectorOverrides(BASE_SELECTORS[site], overrides[site]),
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
    settings.sites[site] = on;
  });
  if (!on) {
    const tabs = await chrome.tabs.query({ url: `https://${SITE_HOST[site]}/*` });
    await Promise.all(tabs.map((tab) => (tab.id == null ? null : chrome.tabs.sendMessage(tab.id, { type: "disable" }).catch(() => undefined))));
  }
  return { ok: true };
}

async function saveConnection(url: string, token: string, room: string): Promise<Record<string, unknown>> {
  const settings = await load();
  const credential = token || settings.credential;
  if (!credential) return { state: "rejected" };
  const result = await probeServer({ url, token: credential, room });
  if (result.state !== "connected") return result;
  settings.serverUrl = url.replace(/\/+$/, "");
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
  await flushWhenOnline(true, () => rawStore(settings).flush());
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
    await flushWhenOnline(true, () => rawStore(settings).flush());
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

async function siteCheck(site: SiteId, settings: Settings): Promise<"off" | "found" | "missing" | "unknown"> {
  if (!settings.sites[site]) return "off";
  const tabs = await chrome.tabs.query({ url: `https://${SITE_HOST[site]}/*` });
  const tab = tabs.find((item) => item.id != null);
  if (!tab?.id) return "unknown";
  try {
    const res = (await chrome.tabs.sendMessage(tab.id, { type: "composer-check" })) as { found?: boolean };
    return res?.found ? "found" : "missing";
  } catch {
    return "unknown";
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

function rawStore(settings: Settings): RawStore {
  return new RawStore({
    base: settings.serverUrl,
    token: settings.credential,
    queue: new RawQueue(),
  });
}

async function rememberPost(message: Record<string, unknown>, raw: string, externalId: string): Promise<void> {
  const baseId = await messageExternalId({
    site: String(message.site ?? ""),
    path: String(message.path ?? ""),
    index: Number(message.index ?? 0),
    text: raw,
    generation: 0,
  });
  const posted = await readPosted();
  posted[baseId] = { at: Date.now(), externalId, generation: Number(message.generation ?? 0) };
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

function deleteQueue(): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase("ctxlayer-raw");
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
