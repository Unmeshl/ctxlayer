import { chromium, expect, test } from "@playwright/test";
import path from "node:path";
import { startMock } from "./mock-server";

test("options confirm save every turn, and a long chat offers a fresh chat", async () => {
  const mock = await startMock(8793);
  const extension = path.resolve("dist");
  const context = await chromium.launchPersistentContext("", {
    headless: false,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--no-first-run",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
    ],
  });
  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker");
    const extensionId = new URL(worker.url()).host;
    await worker.evaluate(async ({ api }) => {
      await chrome.storage.local.set({
        "ctxlayer.settings": {
          credential: "",
          serverUrl: api,
          thread: "room-1",
          sites: { claude: true, chatgpt: false, grok: false },
          cap: 2000,
          saveEveryTurn: false,
          offerFreshChat: true,
          agent: "",
        },
      });
    }, { api: mock.api });
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await options.locator("#agent-token").fill("test-key");
    await options.getByRole("button", { name: "Save and test" }).click();
    await expect(options.getByText(/Connected as ada/)).toBeVisible();
    const save = options.locator("#autosave");
    await expect(save).toHaveAttribute("aria-checked", "false");
    await expect(options.getByText("Offer a fresh chat when a chat gets long")).toBeVisible();
    await save.click();
    await expect(options.getByText("Save every turn without a preview?")).toBeVisible();
    await options.getByRole("button", { name: "Cancel" }).click();
    await expect(save).toHaveAttribute("aria-checked", "false");
    await save.click();
    await options.getByRole("button", { name: "Turn on" }).click();
    await expect(save).toHaveAttribute("aria-checked", "true");

    const chat = await context.newPage();
    await chat.goto(mock.longUrl);
    await worker.evaluate(async (chatUrl) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url?.startsWith(chatUrl));
      if (!tab?.id) throw new Error("chat tab missing");
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content-claude.js"] });
    }, mock.longUrl);
    const fresh = chat.getByRole("button", { name: "↗ Fresh chat" });
    await expect(fresh).toBeVisible();
    await fresh.click();
    await expect(chat.getByText("Fresh chat from room-1")).toBeVisible();
    await expect(chat.getByRole("button", { name: "Open fresh chat" })).toBeVisible();
  } finally {
    await context.close();
    await mock.close();
  }
});
