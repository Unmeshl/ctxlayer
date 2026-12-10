import { checkIcon } from "../ui/icons";
import type { SiteId } from "../shared/types";
import { SITE_HOST } from "../shared/types";

interface OptionsPayload {
  signedIn: boolean;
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
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

void boot();

async function boot(): Promise<void> {
  const payload = (await chrome.runtime.sendMessage({ type: "get-options" })) as OptionsPayload;
  paint(payload);
  wire(payload);
}

function paint(p: OptionsPayload): void {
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

function wire(initial: OptionsPayload): void {
  $("sign-in").addEventListener("click", () => void signIn());
  $("pair").addEventListener("click", () => void pair());
  $("sign-out").addEventListener("click", () => void mutate({ type: "sign-out" }));
  $("remove-key").addEventListener("click", () => void mutate({ type: "remove-key" }));
  $("rooms-retry").addEventListener("click", () => void mutate({ type: "refresh-rooms" }));
  $("rooms-refresh").addEventListener("click", () => void mutate({ type: "refresh-rooms" }));
  $("open-app").addEventListener("click", () => {
    if (initial.appUrl) void chrome.tabs.create({ url: initial.appUrl });
  });
  $("privacy").addEventListener("click", () => {
    if (initial.privacyUrl) void chrome.tabs.create({ url: initial.privacyUrl });
  });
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

function flash(): void {
  const saved = $("saved");
  saved.replaceChildren(checkIcon(), document.createTextNode(" Saved"));
  window.setTimeout(() => {
    saved.replaceChildren();
  }, 2000);
}
