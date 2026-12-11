import { chromium, expect, test } from "@playwright/test";
import path from "node:path";
import { holdNextHasNew, startMock } from "./mock-server";

test("the toolbar action popup measures 360px", async () => {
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
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await options.evaluate(() => {
      const button = document.createElement("button");
      button.id = "open-popup";
      button.textContent = "Open popup";
      button.addEventListener("click", () => {
        void chrome.action.openPopup();
      });
      document.body.append(button);
    });
    await options.locator("#open-popup").click();
    await options.waitForTimeout(400);
    const box = await options.evaluate(() => {
      const views = chrome.extension.getViews({ type: "popup" });
      const view = views[0];
      if (!view) return { views: views.length };
      const doc = view.document;
      return {
        views: views.length,
        inner: view.innerWidth,
        outer: view.outerWidth,
        html: doc.documentElement.getBoundingClientRect().width,
        body: doc.body.getBoundingClientRect().width,
        scroll: doc.documentElement.scrollWidth,
        panel: doc.querySelector(".popup")?.getBoundingClientRect().width ?? 0,
      };
    });
    console.log(`ACTION_POPUP_WIDTH ${JSON.stringify(box)}`);
    expect(box.inner).toBe(360);
    expect(box.html).toBe(360);
    expect(box.body).toBe(360);
  } finally {
    await context.close();
  }
});

test("popup is 360px, a failed retest shows one state, and a page without a composer has no pill", async () => {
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
    await worker.evaluate(async (api) => {
      await chrome.storage.local.set({
        "ctxlayer.settings": {
          credential: "test-key",
          serverUrl: api,
          thread: "room-1",
          sites: { claude: true, chatgpt: false, grok: false },
          deviceId: "device-test",
          storeId: "ctx-local",
          layerId: "",
          scope: "",
          cap: 2000,
          autoSave: false,
          agent: "ada",
          lastConnectedAt: Date.now(),
          lastUpdatedAt: null,
          checkedAt: Date.now(),
          recentRooms: [],
        },
      });
    }, mock.api);

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    expect(await popup.evaluate(() => document.body.getBoundingClientRect().width)).toBe(360);
    expect(await popup.evaluate(() => document.documentElement.getBoundingClientRect().width)).toBe(360);
    await expect(popup.locator("footer")).toContainText("Settings");
    await expect(popup.locator("#updated")).toContainText(/Updated\s+\d{1,2}:\d{2}\s*[AP]M/);

    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    const permitted = await worker.evaluate(async () => chrome.permissions.contains({ origins: ["https://claude.ai/*"] }));
    const expected = permitted ? "On · open claude.ai to check" : "Off · extension does nothing on this site";
    await expect(options.locator("#claude-status")).toHaveText(expected);
    if (permitted) {
      expect(status).toBe("On · open claude.ai to check");
      await expect(options.locator("#claude")).toHaveAttribute("aria-checked", "true");
      await expect(options.locator("#claude-status a")).toHaveAttribute("href", "https://claude.ai/");
      await expect(options.locator("#claude-status a")).toHaveAttribute("target", "_blank");
    } else {
      await expect(options.locator("#claude")).toHaveAttribute("aria-checked", "false");
    }

    const blank = await context.newPage();
    await blank.goto(`${mock.api}/blank`);
    await worker.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url === url);
      if (!tab?.id) throw new Error("blank tab missing");
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content-claude.js"] });
    }, blank.url());
    await expect(blank.getByRole("button", { name: "Room context" })).toHaveCount(0);

    await expect(options.getByText(/Connected as ada/)).toBeVisible();
    const held = holdNextHasNew();
    const retest = options.getByRole("button", { name: "Save and test" }).click();
    await expect(options.locator("#conn-result")).toContainText("Testing");
    await expect(options.getByText("Connected as")).toHaveCount(0);
    await expect(options.locator("#save-test")).toBeDisabled();
    held.release();
    await retest;
    await expect(options.getByText(/Connected as ada/)).toBeVisible();

    const save = options.getByRole("button", { name: "Save and test" });
    await expect(save).toBeEnabled();
    await options.evaluate(() => {
      const nodes = [document.getElementById("conn-result"), document.getElementById("save-test")].filter((node): node is HTMLElement => node != null);
      const seen: string[] = [];
      const mark = window as unknown as { __seen: string[]; __disabledDuringTest: boolean };
      mark.__seen = seen;
      mark.__disabledDuringTest = false;
      const button = document.getElementById("save-test") as HTMLButtonElement | null;
      for (const node of nodes) {
        new MutationObserver(() => {
          seen.push(node.textContent ?? "");
          if (button && button.disabled && (button.textContent ?? "").includes("Testing")) mark.__disabledDuringTest = true;
        }).observe(node, { childList: true, subtree: true, characterData: true, attributes: true });
      }
    });
    await mock.close();
    await save.click();
    await expect(options.locator("#connection .banner:visible")).toHaveCount(1);
    await expect(options.locator("#conn-result")).toContainText("Can't reach ctxlayer");
    await expect(options.getByText("Connected as")).toHaveCount(0);
    await expect(options.locator("#conn-blocked")).toBeHidden();
    const seen = await options.evaluate(() => (window as unknown as { __seen: string[] }).__seen.join("\n"));
    const disabledDuringTest = await options.evaluate(() => (window as unknown as { __disabledDuringTest: boolean }).__disabledDuringTest);
    expect(seen).toContain("Testing…");
    expect(disabledDuringTest).toBe(true);
    for (const shot of seen.split("\n")) {
      expect(shot.includes("Connected as") && shot.includes("Testing")).toBe(false);
    }
  } finally {
    await context.close();
    await mock.close().catch(() => undefined);
  }
});
