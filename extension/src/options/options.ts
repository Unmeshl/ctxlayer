import { checkIcon } from "../ui/icons";
import { canTestConnection, connectedLine, isDefaultServer, savedTokenLine, validateServerUrl, validateToken, DEFAULT_SERVER } from "../domain/connection";
import type { SiteId } from "../shared/types";
import { SITE_HOST } from "../shared/types";

interface OptionsPayload {
  signedIn: boolean;
  connected: boolean;
  agent: string;
  room: string;
  rooms: string[];
  roomsState: "loading" | "error" | "empty" | "ready" | "signedout";
  sites: Record<SiteId, boolean>;
  checks: Record<SiteId, "off" | "found" | "missing" | "unknown">;
  cap: 1000 | 2000 | 4000;
  autoSave: boolean;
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

function paint(p: OptionsPayload): void {
  const url = $<HTMLInputElement>("server-url");
  if (document.activeElement !== url) url.value = p.serverUrl || DEFAULT_SERVER;
  $("reset-server").hidden = isDefaultServer(url.value);
  const saved = Boolean(p.tokenLast4);
  $("token-entry").hidden = saved;
  $("token-saved").hidden = !saved;
  if (saved) $("token-saved-text").textContent = savedTokenLine(p.tokenLast4);
  if (p.connected && p.checkedAt) {
    const row = $("conn-result");
    row.replaceChildren();
    const dot = document.createElement("span");
    dot.className = "dot";
    row.append(dot, document.createTextNode(` ${connectedLine(p.agent, p.checkedAt)}`));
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
  $("room-signed-out").hidden = p.roomsState !== "signedout";
  $("room-loading").hidden = p.roomsState !== "loading";
  $("room-error").hidden = p.roomsState !== "error";
  $("room-empty").hidden = p.roomsState !== "empty";
  $("room-ready").hidden = p.roomsState !== "ready";
  const select = $<HTMLSelectElement>("room-select");
  select.replaceChildren();
  for (const room of p.rooms) select.append(new Option(room, room));
  if (p.rooms.includes(p.room)) select.value = p.room;
  (["claude", "chatgpt", "grok"] as SiteId[]).forEach((site) => {
    const sw = $<HTMLButtonElement>(site);
    const on = p.sites[site];
    sw.setAttribute("aria-checked", String(on));
    sw.disabled = !p.signedIn;
    $(`${site}-status`).textContent = statusLine(on, p.checks[site]);
  });
  $<HTMLSelectElement>("cap").value = String(p.cap);
  $<HTMLSelectElement>("cap").disabled = !p.signedIn;
  const auto = $<HTMLButtonElement>("autosave");
  auto.setAttribute("aria-checked", String(p.autoSave));
  auto.disabled = !p.signedIn;
  $("auto-help").textContent = p.autoSave
    ? "On. When on, you still see a short preview before anything is posted."
    : "Off. When on, you still see a short preview before anything is posted.";
}

function statusLine(on: boolean, check: OptionsPayload["checks"]["claude"]): string {
  if (!on) return "Off · extension does nothing on this site";
  if (check === "found") return "Prompt box found · checked just now";
  if (check === "missing") return "Prompt box not found · the page may have changed";
  return "";
}

function wire(): void {
  $("sign-in").addEventListener("click", () => void signIn());
  $("pair").addEventListener("click", () => void pair());
  $("sign-out").addEventListener("click", () => void mutate({ type: "sign-out" }));
  $("remove-key").addEventListener("click", () => void mutate({ type: "remove-key" }));
  $("rooms-retry").addEventListener("click", () => void mutate({ type: "refresh-rooms" }));
  $("rooms-refresh").addEventListener("click", () => void mutate({ type: "refresh-rooms" }));
  $("open-app").addEventListener("click", () => {
    if (links.appUrl) void chrome.tabs.create({ url: links.appUrl });
  });
  $("privacy").addEventListener("click", () => {
    if (links.privacyUrl) void chrome.tabs.create({ url: links.privacyUrl });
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
  $<HTMLSelectElement>("room-select").addEventListener("change", (event) => {
    void mutate({ type: "set-room", room: (event.target as HTMLSelectElement).value });
  });
  $<HTMLSelectElement>("cap").addEventListener("change", (event) => {
    void mutate({ type: "set-cap", cap: Number((event.target as HTMLSelectElement).value) });
  });
  $("autosave").addEventListener("click", () => {
    const on = $("autosave").getAttribute("aria-checked") !== "true";
    void mutate({ type: "set-autosave", on });
  });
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
  $("conn-blocked").hidden = true;
  if (!isDefaultServer(url)) {
    const origin = new URL(url).origin + "/*";
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (!granted) {
      $("conn-blocked").hidden = false;
      return;
    }
  }
  const button = $<HTMLButtonElement>("save-test");
  button.disabled = true;
  button.replaceChildren(Object.assign(document.createElement("span"), { className: "spin" }), document.createTextNode("Testing…"));
  urlInput.disabled = true;
  tokenInput.disabled = true;
  $<HTMLButtonElement>("token-toggle").disabled = true;
  const room = $<HTMLSelectElement>("room-select").value;
  const result = (await chrome.runtime.sendMessage({ type: "save-connection", url, token, room })) as {
    state?: string;
    agent?: string;
    checkedAt?: number;
    host?: string;
    status?: number;
  };
  urlInput.disabled = false;
  tokenInput.disabled = false;
  $<HTMLButtonElement>("token-toggle").disabled = false;
  button.replaceChildren(document.createTextNode("Save and test"));
  refreshSaveButton();
  renderConnectionResult(result);
  if (result.state === "connected") {
    tokenInput.value = "";
    flash();
    await boot();
  }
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
    banner.textContent = `Can't reach ctxlayer at ${result.host ?? "the server"}. Check that ctx-local is running.`;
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
