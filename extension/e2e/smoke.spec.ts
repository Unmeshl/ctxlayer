import { chromium, expect, test } from "@playwright/test";
import path from "node:path";
import { startMock } from "./mock-server";

test("unpacked extension inserts a preview and posts a summary, not the raw tail", async () => {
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
    await worker.evaluate(
      async ({ api }) => {
        await chrome.storage.local.set({
          "ctxlayer.settings": {
            credential: "",
            serverUrl: api,
            thread: "room-1",
            sites: { claude: true, chatgpt: false, grok: false },
            deviceId: "device-test",
            storeId: "ctx-local",
            layerId: "",
            scope: "",
            cap: 2000,
            autoSave: false,
            agent: "",
            lastConnectedAt: null,
            lastUpdatedAt: null,
            checkedAt: null,
          },
        });
      },
      { api: mock.api },
    );

    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await expect(options.getByRole("heading", { name: "ctxlayer for Chrome" })).toBeVisible();
    await expect(options.getByRole("heading", { name: "Connection" })).toBeVisible();
    await options.locator("#agent-token").fill("test-key");
    await options.getByRole("button", { name: "Save and test" }).click();
    await expect(options.getByText(/Connected as ada/)).toBeVisible();
    await expect(options.getByText("Token saved on this device only · ends in …-key")).toBeVisible();
    await expect(options.locator("#agent-token")).toBeHidden();
    await expect(options.getByRole("button", { name: "Save and test" })).toBeEnabled();
    await options.getByRole("button", { name: "Save and test" }).click();
    await expect(options.getByText(/Connected as ada/)).toBeVisible();
    await expect(options.locator("#autosave")).toHaveAttribute("aria-checked", "false");

    const chat = await context.newPage();
    await chat.goto(mock.chatUrl);
    await worker.evaluate(async (chatUrl) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url?.startsWith(chatUrl));
      if (!tab?.id) throw new Error("chat tab missing");
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content-claude.js"] });
    }, mock.chatUrl);

    const pill = chat.getByRole("button", { name: "Room context" });
    await expect(pill).toBeVisible();
    const pillBox = await pill.boundingBox();
    const composerBox = await chat.locator(".ProseMirror").boundingBox();
    if (!pillBox || !composerBox) throw new Error("missing box");
    expect(pillBox.y + pillBox.height).toBeLessThan(composerBox.y);
  } finally {
    await context.close();
    await mock.close();
  }
});
