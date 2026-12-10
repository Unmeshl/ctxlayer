import { chromium, expect, test } from "@playwright/test";
import path from "node:path";
import { assistantText, rawTail, startMock } from "./mock-server";

test("unpacked extension inserts a preview and posts a summary, not the raw tail", async () => {
  const mock = await startMock();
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
      async ({ api, raw }) => {
        await chrome.storage.local.set({
          "ctxlayer.settings": {
            credential: "",
            apiBase: api,
            thread: "room-1",
            storeUrl: raw,
            sites: { claude: true, chatgpt: false, grok: false },
            deviceId: "device-test",
            storeId: "ctx-local",
            layerId: "web",
            cap: 2000,
            autoSave: false,
            agent: "",
            lastConnectedAt: null,
            lastUpdatedAt: null,
          },
        });
      },
      { api: mock.api, raw: mock.raw },
    );

    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await expect(options.getByRole("heading", { name: "ctxlayer for Chrome" })).toBeVisible();
    await expect(options.getByText("You’re signed out")).toBeVisible();
    await options.getByText("Pair with a key instead").click();
    await options.locator("#k").fill("test-key");
    await options.getByRole("button", { name: "Pair" }).click();
    await expect(options.getByText("Signed in as ada")).toBeVisible();
    await expect(options.locator("#autosave")).toHaveAttribute("aria-checked", "false");

    const chat = await context.newPage();
    await chat.goto(mock.chatUrl);
    await worker.evaluate(async (chatUrl) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url?.startsWith(chatUrl));
      if (!tab?.id) throw new Error("chat tab missing");
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content-claude.js"] });
    }, mock.chatUrl);

    await chat.getByRole("button", { name: "Room context" }).click();
    await expect(chat.getByText("This exact text goes into your prompt box. You press send.")).toBeVisible();
    await chat.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(chat.locator(".ProseMirror")).toContainText("[End room context]");
    await expect(chat.locator(".ProseMirror")).toContainText("Launch checklist is 6 of 9 done.");
    expect(mock.apiHits.some((hit) => hit.url.startsWith("/v1/commit"))).toBe(false);

    await chat.getByRole("button", { name: /Post this message to room-1/ }).last().click();
    const area = chat.getByRole("textbox", { name: "Text to post" });
    await expect(area).toBeVisible();
    await expect(area).not.toHaveValue(new RegExp(rawTail()));
    await chat.getByRole("button", { name: "Post to room", exact: true }).click();
    await expect.poll(() => mock.apiHits.filter((hit) => hit.url.startsWith("/v1/ingest")).length).toBe(1);
    await expect.poll(() => mock.rawHits.length).toBe(1);

    const ingest = mock.apiHits.find((hit) => hit.url.startsWith("/v1/ingest"));
    const raw = mock.rawHits[0];
    expect(ingest?.body).not.toContain(rawTail());
    expect(ingest?.body).toContain("pointer");
    expect(ingest?.authorization).toBe("Bearer test-key");
    expect(raw.body).toContain(assistantText());
    expect(raw.authorization).toBe("");
    expect(mock.apiHits.some((hit) => hit.url.startsWith("/v1/commit"))).toBe(false);
  } finally {
    await context.close();
    await mock.close();
  }
});
