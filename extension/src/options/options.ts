import { checkIcon } from "../ui/icons";
import { canTestConnection, connectedLine, isDefaultServer, savedTokenLine, unreachableMessage, validateServerUrl, validateToken, DEFAULT_SERVER } from "../domain/connection";
import {
  checkingLabel,
  filterRooms,
  roomForbidden,
  ROOM_EMPTY_HELP,
  ROOM_TOKEN_REJECTED,
  showUseOption,
  useLabel,
  validateRoomName,
  normalizeRoomName,
} from "../domain/rooms";
import { linkShown } from "../domain/post-copy";
import { saveConfirmBody, saveConfirmIdentity, saveEveryTurnHelp } from "../domain/save-turn";
import { describeSite, type SiteCheckState } from "../domain/sites";
import type { SiteId } from "../shared/types";
import { SITE_HOST } from "../shared/types";

interface OptionsPayload {
  signedIn: boolean;
  connected: boolean;
  agent: string;
  room: string;
  rooms: string[];
  localRooms: string[];
  recentRooms: string[];
  roomsState: "loading" | "error" | "ready" | "signedout";
  roomsReachable: boolean;
  sites: Record<SiteId, boolean>;
  checks: Record<SiteId, { state: SiteCheckState; at: number | null; fresh: boolean }>;
  cap: 1000 | 2000 | 4000;
  autoSave: boolean;
  saveEveryTurn: boolean;
  saveEveryTurnConfirmed: boolean;
  offerFreshChat: boolean;
  freshDismissedCount: number;
  privacyUrl: string;
  appUrl: string;
  serverUrl: string;
  tokenLast4: string;
  checkedAt: number | null;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let links = { privacyUrl: "", appUrl: "" };
let wired = false;
let bootGen = 0;
let activeRoom = "";
let roomChoices: string[] = [];
let roomsReachable = true;
let showingProbe = false;

void boot();

async function boot(): Promise<void> {
  const gen = ++bootGen;
  const payload = (await chrome.runtime.sendMessage({ type: "get-options" })) as OptionsPayload;
  if (gen !== bootGen) return;
  links = { privacyUrl: payload.privacyUrl, appUrl: payload.appUrl };
  paint(payload);
  if (!wired) {
    wire();
    wired = true;
  }
}

let painted: OptionsPayload | null = null;

function paint(p: OptionsPayload): void {
  painted = p;
  const url = $<HTMLInputElement>("server-url");
  if (document.activeElement !== url) url.value = p.serverUrl || DEFAULT_SERVER;
  $("reset-server").hidden = isDefaultServer(url.value);
  const saved = Boolean(p.tokenLast4);
  $("token-entry").hidden = saved;
  $("token-saved").hidden = !saved;
  if (saved) $("token-saved-text").textContent = savedTokenLine(p.tokenLast4);
  if (!showingProbe) {
    const row = $("conn-result");
    row.replaceChildren();
    if (p.connected && p.checkedAt) {
      const dot = document.createElement("span");
      dot.className = "dot";
      row.append(dot, document.createTextNode(` ${connectedLine(p.agent, p.checkedAt)}`));
    }
  }
  const locked = !p.connected;
  for (const id of ["account-locked", "room-locked", "sites-locked"]) $(id).hidden = !locked;
  $<HTMLFieldSetElement>("account-fields").disabled = locked;
  $<HTMLFieldSetElement>("room-fields").disabled = locked;
  $<HTMLFieldSetElement>("sites-fields").disabled = locked;
  refreshSaveButton();

  $("signed-out").hidden = p.signedIn;
  $("signed-in").hidden = !p.signedIn;
  const name = $("signed-name");
  name.textContent = p.agent ? `Signed in as ${p.agent}` : "Signed in";
  $("signed-note").textContent = p.agent ? `Posts appear as “${p.agent}” and are marked “via extension”.` : "";
  activeRoom = p.room;
  roomChoices = p.rooms;
  roomsReachable = p.roomsReachable;
  const roomInput = $<HTMLInputElement>("room-input");
  if (document.activeElement !== roomInput) roomInput.value = p.room;
  $("room-load-error").hidden = p.roomsState !== "error";
  $("room-empty-help").hidden = p.localRooms.length > 0 || p.recentRooms.length > 0;
  $("room-empty-help").textContent = ROOM_EMPTY_HELP;
  if (location.hash === "#room") {
    roomInput.focus();
    renderRoomList(roomInput.value);
  }
  (["claude", "chatgpt", "grok"] as SiteId[]).forEach((site) => {
    const sw = $<HTMLButtonElement>(site);
    const on = p.sites[site];
    sw.setAttribute("aria-checked", String(on));
    sw.disabled = !p.signedIn;
    paintSiteStatus(site, on, p.checks[site]);
  });
  $<HTMLSelectElement>("cap").value = String(p.cap);
  $<HTMLSelectElement>("cap").disabled = !p.signedIn;
  const auto = $<HTMLButtonElement>("autosave");
  const saving = p.saveEveryTurn === true;
  auto.setAttribute("aria-checked", String(saving));
  auto.disabled = !p.signedIn || !p.room;
  $("auto-help").textContent = saveEveryTurnHelp(p.room);
  $("save-room").hidden = Boolean(p.room) || !p.signedIn;
  $("save-confirm-body").textContent = saveConfirmBody(p.room);
  $("save-confirm-who").textContent = saveConfirmIdentity(p.agent);
  const fresh = $<HTMLButtonElement>("fresh-offer");
  fresh.setAttribute("aria-checked", String(p.offerFreshChat !== false));
  fresh.disabled = !p.signedIn;
  $("fresh-reset").hidden = !(p.offerFreshChat !== false && (p.freshDismissedCount ?? 0) > 0);
  $<HTMLButtonElement>("privacy").hidden = !linkShown(links.privacyUrl);
  $<HTMLButtonElement>("app").hidden = !linkShown(links.appUrl);
}

function wireRoom(): void {
  const input = $<HTMLInputElement>("room-input");
  const list = $("room-list");
  list.className = "combo-list";
  input.addEventListener("focus", () => renderRoomList(input.value));
  input.addEventListener("input", () => {
    clearRoomError();
    renderRoomList(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (list.hidden) renderRoomList(input.value);
      const options = [...list.querySelectorAll<HTMLElement>("[role='option']")];
      if (!options.length) return;
      roomActive = event.key === "ArrowDown" ? Math.min(options.length - 1, roomActive + 1) : Math.max(0, roomActive - 1);
      markRoomActive(options);
      return;
    }
    if (event.key === "Escape") {
      closeRoomList();
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    const options = [...list.querySelectorAll<HTMLElement>("[role='option']")];
    const current = options[roomActive];
    if (current?.dataset.use === "true") {
      void useTypedRoom(input.value);
      return;
    }
    if (current?.dataset.room) {
      void selectListedRoom(current.dataset.room);
      return;
    }
    const name = normalizeRoomName(input.value);
    if (name && roomChoices.includes(name)) void selectListedRoom(name);
    else void useTypedRoom(input.value);
  });
  input.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (list.contains(document.activeElement)) return;
      closeRoomList();
      if (!input.value.trim()) return;
      const invalid = validateRoomName(input.value);
      if (invalid) setRoomError(invalid);
    }, 0);
  });
}

let roomActive = -1;
let pendingRoom = "";

function renderRoomList(typed: string): void {
  const input = $<HTMLInputElement>("room-input");
  const list = $("room-list");
  const shown = filterRooms(roomChoices, typed);
  list.replaceChildren();
  shown.forEach((room, index) => {
    const option = document.createElement("li");
    option.setAttribute("role", "option");
    option.id = `room-opt-${index}`;
    option.dataset.room = room;
    option.textContent = room;
    option.addEventListener("mousedown", (event) => event.preventDefault());
    option.addEventListener("click", () => void selectListedRoom(room));
    list.append(option);
  });
  if (showUseOption(typed, roomChoices)) {
    if (shown.length) {
      const rule = document.createElement("li");
      rule.setAttribute("role", "separator");
      list.append(rule);
    }
    const use = document.createElement("li");
    use.setAttribute("role", "option");
    use.id = "room-opt-use";
    use.className = "use";
    use.dataset.use = "true";
    use.textContent = useLabel(typed);
    const disabled = !roomsReachable || validateRoomName(typed) != null;
    if (disabled) use.setAttribute("aria-disabled", "true");
    use.addEventListener("mousedown", (event) => event.preventDefault());
    use.addEventListener("click", () => {
      if (use.getAttribute("aria-disabled") === "true") {
        const invalid = validateRoomName(typed);
        if (invalid) setRoomError(invalid);
        return;
      }
      void useTypedRoom(typed);
    });
    list.append(use);
  }
  roomActive = -1;
  const open = list.childElementCount > 0;
  list.hidden = !open;
  input.setAttribute("aria-expanded", String(open));
  input.removeAttribute("aria-activedescendant");
}

function closeRoomList(): void {
  $("room-list").hidden = true;
  $<HTMLInputElement>("room-input").setAttribute("aria-expanded", "false");
  roomActive = -1;
}

function markRoomActive(options: HTMLElement[]): void {
  options.forEach((option, index) => option.setAttribute("aria-selected", String(index === roomActive)));
  const current = options[roomActive];
  if (current) $<HTMLInputElement>("room-input").setAttribute("aria-activedescendant", current.id);
}

async function selectListedRoom(room: string): Promise<void> {
  closeRoomList();
  clearRoomError();
  $<HTMLInputElement>("room-input").value = room;
  if (room === activeRoom) return;
  await mutate({ type: "set-room", room });
}

async function useTypedRoom(raw: string): Promise<void> {
  const invalid = validateRoomName(raw);
  if (invalid) {
    setRoomError(invalid);
    return;
  }
  if (!roomsReachable) return;
  const name = normalizeRoomName(raw);
  pendingRoom = name;
  closeRoomList();
  const checking = $("room-checking");
  checking.hidden = false;
  checking.textContent = checkingLabel(name);
  const input = $<HTMLInputElement>("room-input");
  input.disabled = true;
  const result = (await chrome.runtime.sendMessage({ type: "check-room", name })) as { state?: string; host?: string };
  input.disabled = false;
  checking.hidden = true;
  $("room-unreachable").hidden = true;
  if (result.state === "connected") {
    clearRoomError();
    flash();
    await boot();
    return;
  }
  if (result.state === "rejected") setRoomError(ROOM_TOKEN_REJECTED);
  else if (result.state === "wrong-room") setRoomError(roomForbidden(name));
  else if (result.state === "unreachable") showRoomUnreachable(result.host || "the server");
}

function showRoomUnreachable(host: string): void {
  const banner = $("room-unreachable");
  banner.hidden = false;
  banner.replaceChildren(document.createTextNode(`${unreachableMessage(host)} `));
  const again = document.createElement("button");
  again.type = "button";
  again.className = "btn small";
  again.textContent = "Try again";
  again.addEventListener("click", () => void useTypedRoom(pendingRoom));
  banner.append(again);
}

function setRoomError(message: string): void {
  const input = $<HTMLInputElement>("room-input");
  const node = $("room-name-error");
  node.hidden = false;
  node.textContent = message;
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-describedby", "room-name-error");
}

function clearRoomError(): void {
  const input = $<HTMLInputElement>("room-input");
  $("room-name-error").hidden = true;
  $("room-name-error").textContent = "";
  input.removeAttribute("aria-invalid");
  input.removeAttribute("aria-describedby");
}

function paintSiteStatus(site: SiteId, on: boolean, check: OptionsPayload["checks"]["claude"]): void {
  const node = $(`${site}-status`);
  const view = describeSite({ on, check: check.state, host: SITE_HOST[site], at: check.at, fresh: check.fresh });
  node.className = view.tone === "warn" ? "warn" : "";
  node.replaceChildren(
    ...view.parts.map((part) => {
      if (!part.href) return document.createTextNode(part.text);
      const link = document.createElement("a");
      link.href = part.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = part.text;
      return link;
    }),
  );
}

function wire(): void {
  $("sign-in").addEventListener("click", () => void signIn());
  $("pair").addEventListener("click", () => void pair());
  $("sign-out").addEventListener("click", () => void mutate({ type: "sign-out" }));
  $("remove-key").addEventListener("click", () => void mutate({ type: "remove-key" }));
  $("rooms-retry").addEventListener("click", () => void mutate({ type: "refresh-rooms" }));
  $("privacy").addEventListener("click", () => {
    if (linkShown(links.privacyUrl)) void chrome.tabs.create({ url: links.privacyUrl });
  });
  $("app").addEventListener("click", () => {
    if (linkShown(links.appUrl)) void chrome.tabs.create({ url: links.appUrl });
  });
  const url = $<HTMLInputElement>("server-url");
  const token = $<HTMLInputElement>("agent-token");
  url.addEventListener("input", () => {
    $("reset-server").hidden = isDefaultServer(url.value);
    refreshSaveButton();
  });
  token.addEventListener("input", () => refreshSaveButton());
  url.addEventListener("blur", () => showUrlError(true));
  token.addEventListener("blur", () => {
    token.value = token.value.trim();
    showTokenError(true);
  });
  $("reset-server").addEventListener("click", () => {
    url.value = DEFAULT_SERVER;
    $("reset-server").hidden = true;
    clearFieldError(url, "server-error");
    refreshSaveButton();
  });
  $("token-toggle").addEventListener("click", () => {
    const show = token.type === "password";
    token.type = show ? "text" : "password";
    const toggle = $("token-toggle");
    toggle.setAttribute("aria-pressed", String(show));
    toggle.setAttribute("aria-label", show ? "Hide token" : "Show token");
  });
  $("token-replace").addEventListener("click", () => {
    $("token-saved").hidden = true;
    $("token-entry").hidden = false;
    token.value = "";
    token.type = "password";
    $("token-toggle").setAttribute("aria-pressed", "false");
    $("token-toggle").setAttribute("aria-label", "Show token");
    token.focus();
    refreshSaveButton();
  });
  $("token-remove").addEventListener("click", () => void mutate({ type: "remove-key" }));
  $("save-test").addEventListener("click", () => void saveAndTest());
  $("conn-allow").addEventListener("click", () => void saveAndTest());
  wireRoom();
  $<HTMLSelectElement>("cap").addEventListener("change", (event) => {
    void mutate({ type: "set-cap", cap: Number((event.target as HTMLSelectElement).value) });
  });
  $("autosave").addEventListener("click", () => {
    const on = $("autosave").getAttribute("aria-checked") !== "true";
    if (!on) {
      $("save-confirm").hidden = true;
      void mutate({ type: "set-autosave", on: false });
      return;
    }
    if (!painted?.saveEveryTurnConfirmed) {
      $("save-confirm").hidden = false;
      $("save-confirm-title").focus();
      return;
    }
    void mutate({ type: "set-autosave", on: true, confirm: true });
  });
  $("save-cancel").addEventListener("click", () => {
    $("save-confirm").hidden = true;
    $("autosave").focus();
  });
  $("save-turn-on").addEventListener("click", () => {
    $("save-confirm").hidden = true;
    void mutate({ type: "set-autosave", on: true, confirm: true });
  });
  $("fresh-offer").addEventListener("click", () => {
    const on = $("fresh-offer").getAttribute("aria-checked") !== "true";
    void mutate({ type: "set-fresh-offer", on });
  });
  $("fresh-reset").addEventListener("click", () => void mutate({ type: "reset-fresh-dismissed" }));
  (["claude", "chatgpt", "grok"] as SiteId[]).forEach((site) => {
    $(site).addEventListener("click", () => void toggleSite(site));
  });
  $("remove-all").addEventListener("click", () => {
    $("remove-modal").hidden = false;
  });
  $("remove-cancel").addEventListener("click", () => {
    $("remove-modal").hidden = true;
  });
  $("remove-confirm").addEventListener("click", () => void mutate({ type: "remove-all" }));
}

async function signIn(): Promise<void> {
  $("sign-in-error").hidden = true;
  const result = (await chrome.runtime.sendMessage({ type: "sign-in" })) as { ok?: boolean };
  if (!result?.ok) $("sign-in-error").hidden = false;
  else await boot();
}

async function pair(): Promise<void> {
  const input = $<HTMLInputElement>("k");
  const credential = input.value;
  input.value = "";
  if (!credential.trim()) return;
  const result = (await chrome.runtime.sendMessage({ type: "pair", credential })) as { ok?: boolean };
  if (!result?.ok) $("sign-in-error").hidden = false;
  else {
    flash();
    await boot();
  }
}

async function toggleSite(site: SiteId): Promise<void> {
  const sw = $<HTMLButtonElement>(site);
  const turningOn = sw.getAttribute("aria-checked") !== "true";
  if (turningOn) {
    const granted = await chrome.permissions.request({ origins: [`https://${SITE_HOST[site]}/*`] });
    if (!granted) return;
  }
  await mutate({ type: "set-site", site, on: turningOn });
}

async function mutate(message: unknown): Promise<void> {
  await chrome.runtime.sendMessage(message);
  flash();
  await boot();
}

function refreshSaveButton(): void {
  if (showingProbe) return;
  $<HTMLButtonElement>("save-test").disabled = !canTestConnection({
    url: $<HTMLInputElement>("server-url").value,
    token: $<HTMLInputElement>("agent-token").value,
    savedToken: !$("token-saved").hidden,
  });
}

function showUrlError(visible: boolean): void {
  const input = $<HTMLInputElement>("server-url");
  const message = validateServerUrl(input.value);
  setFieldError(input, "server-error", visible ? message : null);
}

function showTokenError(visible: boolean): void {
  const input = $<HTMLInputElement>("agent-token");
  const message = validateToken(input.value).error;
  setFieldError(input, "token-error", visible ? message : null);
}

function setFieldError(input: HTMLInputElement, errorId: string, message: string | null): void {
  const node = $(errorId);
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    return;
  }
  node.hidden = false;
  node.textContent = message;
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-describedby", errorId);
}

function clearFieldError(input: HTMLInputElement, errorId: string): void {
  setFieldError(input, errorId, null);
}

async function saveAndTest(): Promise<void> {
  const urlInput = $<HTMLInputElement>("server-url");
  const tokenInput = $<HTMLInputElement>("agent-token");
  const savedToken = !$("token-saved").hidden;
  tokenInput.value = tokenInput.value.trim();
  showUrlError(true);
  if (!savedToken) showTokenError(true);
  if (validateServerUrl(urlInput.value)) return;
  if (!savedToken && validateToken(tokenInput.value).error) return;
  const url = urlInput.value.trim();
  const token = savedToken ? "" : validateToken(tokenInput.value).token;
  const button = $<HTMLButtonElement>("save-test");
  showingProbe = true;
  button.disabled = true;
  button.replaceChildren(Object.assign(document.createElement("span"), { className: "spin" }), document.createTextNode("Testing…"));
  urlInput.disabled = true;
  tokenInput.disabled = true;
  $<HTMLButtonElement>("token-toggle").disabled = true;
  clearConnectionResult();
  $("conn-result").replaceChildren(Object.assign(document.createElement("span"), { className: "spin" }), document.createTextNode(" Testing…"));
  try {
    if (!isDefaultServer(url)) {
      const origin = new URL(url).origin + "/*";
      const granted = await chrome.permissions.request({ origins: [origin] });
      if (!granted) {
        clearConnectionResult();
        $("conn-blocked").hidden = false;
        return;
      }
    }
    const room = activeRoom;
    const result = (await chrome.runtime.sendMessage({ type: "save-connection", url, token, room })) as {
      state?: string;
      agent?: string;
      checkedAt?: number;
      host?: string;
      status?: number;
    };
    clearConnectionResult();
    renderConnectionResult(result);
    if (result.state === "connected") {
      tokenInput.value = "";
      flash();
      await boot();
    }
  } finally {
    showingProbe = false;
    urlInput.disabled = false;
    tokenInput.disabled = false;
    $<HTMLButtonElement>("token-toggle").disabled = false;
    button.replaceChildren(document.createTextNode("Save and test"));
    refreshSaveButton();
  }
}

function clearConnectionResult(): void {
  $("conn-result").replaceChildren();
  $("conn-blocked").hidden = true;
  clearFieldError($<HTMLInputElement>("agent-token"), "token-error");
}

function renderConnectionResult(result: { state?: string; agent?: string; checkedAt?: number; host?: string; status?: number }): void {
  const row = $("conn-result");
  row.replaceChildren();
  clearFieldError($<HTMLInputElement>("agent-token"), "token-error");
  if (result.state === "connected" && result.checkedAt) {
    const dot = document.createElement("span");
    dot.className = "dot";
    row.append(dot, document.createTextNode(` ${connectedLine(result.agent ?? "", result.checkedAt)}`));
    return;
  }
  if (result.state === "rejected") {
    setFieldError($<HTMLInputElement>("agent-token"), "token-error", "This token wasn't accepted. Check it or replace it.");
    return;
  }
  if (result.state === "wrong-room") {
    row.append(document.createTextNode("This token can't use this room. "));
    const link = document.createElement("button");
    link.type = "button";
    link.className = "link";
    link.textContent = "Choose another room";
    link.addEventListener("click", () => document.getElementById("room")?.scrollIntoView());
    row.append(link);
    return;
  }
  if (result.state === "unreachable") {
    const banner = document.createElement("div");
    banner.className = "banner err";
    banner.textContent = unreachableMessage(result.host ?? "the server");
    const again = document.createElement("button");
    again.type = "button";
    again.className = "btn small";
    again.textContent = "Try again";
    again.addEventListener("click", () => void saveAndTest());
    banner.append(" ", again);
    row.append(banner);
    return;
  }
  if (result.state === "other") {
    row.append(document.createTextNode(`Something went wrong (${result.status ?? ""}). Your settings are unchanged. `));
    const again = document.createElement("button");
    again.type = "button";
    again.className = "btn small";
    again.textContent = "Try again";
    again.addEventListener("click", () => void saveAndTest());
    row.append(again);
  }
}

function flash(): void {
  const saved = $("saved");
  saved.replaceChildren(checkIcon(), document.createTextNode(" Saved"));
  window.setTimeout(() => {
    saved.replaceChildren();
  }, 2000);
}
