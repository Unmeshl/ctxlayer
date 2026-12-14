import { OTHER_ROOM_VALUE } from "../domain/rooms";
import { renderPopup, type PopupKind, type PopupModel } from "../ui/popup-view";

interface PopupPayload extends PopupModel {
  previewText: string;
}

const app = document.querySelector("#app")!;
let model: PopupPayload | null = null;

void boot();

async function boot(): Promise<void> {
  paint({ kind: "loading", room: "", rooms: [], agent: "", host: "", updatedLabel: "", lastConnectedLabel: "", previewText: "" });
  const tab = await activeTab();
  const payload = (await chrome.runtime.sendMessage({ type: "get-popup", url: tab?.url ?? "", tabId: tab?.id ?? null })) as PopupPayload;
  model = payload;
  paint(payload);
  document.getElementById("primary")?.focus();
  if (payload.kind === "success") window.setTimeout(() => window.close(), 600);
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== "object" || message.type !== "inserted") return;
  const success: PopupPayload = {
    ...(model ?? { kind: "success", room: "", rooms: [], agent: "", host: "", updatedLabel: "", lastConnectedLabel: "", previewText: "" }),
    kind: "success",
  };
  model = success;
  paint(success);
  window.setTimeout(() => window.close(), 600);
});

function paint(payload: PopupPayload): void {
  app.replaceChildren(renderPopup(payload));
  document.getElementById("primary")?.addEventListener("click", () => void onPrimary());
  document.getElementById("settings")?.addEventListener("click", () => {
    const target = (document.getElementById("settings") as HTMLButtonElement | null)?.dataset.target;
    if (target === "connection") {
      void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#connection") });
      return;
    }
    void chrome.runtime.openOptionsPage();
  });
  document.getElementById("room")?.addEventListener("change", (event) => {
    const room = (event.target as HTMLSelectElement).value;
    if (room === OTHER_ROOM_VALUE) {
      void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#room") });
      window.close();
      return;
    }
    if (!room) return;
    void chrome.runtime.sendMessage({ type: "set-room", room });
  });
  document.getElementById("review-posts")?.addEventListener("click", () => {
    const list = document.getElementById("waiting-list");
    if (list) list.hidden = !list.hidden;
  });
  document.querySelectorAll<HTMLButtonElement>("[data-cancel-post]").forEach((button) => {
    button.addEventListener("click", () => {
      void chrome.runtime.sendMessage({ type: "cancel-post", messageKey: button.dataset.cancelPost }).then(() => boot());
    });
  });
  document.getElementById("save-pause")?.addEventListener("click", () => {
    const tabUrl = model?.host ? `https://${model.host}/` : "";
    void chrome.runtime.sendMessage({ type: "set-save-pause", site: model?.host === "chatgpt.com" ? "chatgpt" : model?.host === "grok.com" ? "grok" : "claude", path: "/", paused: !model?.savePaused }).then(() => boot());
    void tabUrl;
  });
  document.getElementById("site-switch")?.addEventListener("click", () => void onSite());
  document.getElementById("site-switch")?.addEventListener("keydown", (event) => {
    if (event.key === " ") {
      event.preventDefault();
      void onSite();
    }
  });
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") window.close();
});

async function onPrimary(): Promise<void> {
  if (!model) return;
  if (model.kind === "signedout") {
    await chrome.runtime.sendMessage({ type: "sign-in" });
    await boot();
    return;
  }
  if (model.kind === "unreachable") {
    await boot();
    return;
  }
  if (model.kind === "empty") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("options.html#room") });
    return;
  }
  if (model.kind === "unsupported") {
    await chrome.runtime.openOptionsPage();
    return;
  }
  if (model.kind === "siteoff") {
    await onSite();
    return;
  }
  if (model.kind === "dom") {
    if (model.previewText) await navigator.clipboard.writeText(model.previewText);
    return;
  }
  const tab = await activeTab();
  if (tab?.id != null) await chrome.tabs.sendMessage(tab.id, { type: "open-insert" });
}

async function onSite(): Promise<void> {
  if (!model?.host) return;
  const origin = `https://${model.host}/*`;
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) return;
  await chrome.runtime.sendMessage({ type: "set-site-host", host: model.host, on: model.kind === "siteoff" });
  await boot();
}

function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  return chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => tabs[0]);
}

export type { PopupKind };
