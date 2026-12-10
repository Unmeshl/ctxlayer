/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { claudeSelectors } from "../src/adapters/claude";
import { findComposer, findThread, insertAtCaret, latestTurns, messageOnBlock, readMessages, watchThread } from "../src/adapters/read";
import { stableMessageKey } from "../src/domain/external-id";
import { chatgptSelectors } from "../src/adapters/chatgpt";
import { grokSelectors } from "../src/adapters/grok";

const fixture = (name: string) => new JSDOM(readFileSync(path.join(process.cwd(), "test/fixtures", name), "utf8")).window.document;

describe("line breaks", () => {
  it("keeps newlines from each adapter's message DOM", async () => {
    const sites = [
      ["claude", claudeSelectors, "data-testid", "user-message"],
      ["chatgpt", chatgptSelectors, "data-message-author-role", "user"],
      ["grok", grokSelectors, "data-role", "user"],
    ] as const;
    for (const [site, selectors, attr, value] of sites) {
      const dom = new JSDOM("<main></main>", { url: `https://${site}.example/chat/abc` });
      const doc = dom.window.document;
      const main = doc.querySelector("main")!;
      const add = (fill: (el: HTMLElement) => void) => {
        const el = doc.createElement("div");
        el.setAttribute(attr, value);
        fill(el);
        main.append(el);
      };
      add((el) => {
        el.append(doc.createTextNode("one"), doc.createElement("br"), doc.createTextNode("two"));
      });
      add((el) => {
        el.textContent = "one two";
      });
      add((el) => {
        el.append(doc.createTextNode("one\r\n\r\n\r\ntwo"));
      });
      const messages = readMessages(doc, selectors);
      expect(messages.map((message) => message.text)).toEqual(["one\ntwo", "one two", "one\n\n\ntwo"]);
      const keys = await Promise.all(messages.map((message) => stableMessageKey({
        site,
        url: doc.URL,
        text: message.text,
        role: message.role,
        siteMessageId: message.siteId,
      })));
      expect(new Set(keys).size).toBe(3);
    }
  });
});

describe("claude adapter", () => {
  it("reads the latest user and assistant turns from the fixture", () => {
    const doc = fixture("claude.html");
    const read = latestTurns(doc, claudeSelectors);
    expect(read.user?.text).toBe("Latest user note from Claude");
    expect(read.assistant?.text).toBe("Latest assistant note from Claude");
    expect(read.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(findComposer(doc, claudeSelectors)?.getAttribute("contenteditable")).toBe("true");
    const assistant = readMessages(doc, claudeSelectors).find((m) => m.role === "assistant");
    expect(assistant?.actionRow?.getAttribute("data-testid")).toBe("message-actions");
  });

  it("accepts the fallback composer and assistant selectors", () => {
    const doc = fixture("claude-fallback.html");
    expect(latestTurns(doc, claudeSelectors).assistant?.text).toBe("Fallback assistant from Claude");
    const composer = findComposer(doc, claudeSelectors);
    expect(composer).toBeTruthy();
    insertAtCaret(composer!, "Hello");
    expect(composer!.textContent).toContain("keep this draft");
    expect(composer!.textContent).toContain("Hello");
  });

  it("reads data-message-id from the fixture and leaves messages without one unidentified", () => {
    const messages = readMessages(fixture("claude.html"), claudeSelectors);
    expect(messages.find((message) => message.text === "Latest user note from Claude")?.siteId).toBe("u2");
    expect(messages.find((message) => message.text === "Earlier user thought")?.siteId).toBeNull();
    expect(messages.find((message) => message.text.includes("assistant"))?.siteId).toBeNull();
  });

  it("gives a new message a pill after the message list is replaced", async () => {
    for (const changeUrl of [false, true]) {
      const dom = new JSDOM(`<main id="old"><div data-testid="user-message">old</div></main>`, { url: "https://claude.ai/chat/one" });
      const doc = dom.window.document;
      const seen: string[] = [];
      const stop = watchThread(doc, () => claudeSelectors, () => {
        seen.push(readMessages(doc, claudeSelectors).map((message) => message.text).join("|"));
      });
      const next = doc.createElement("main");
      next.id = "new";
      if (changeUrl) dom.window.history.pushState({}, "", "/chat/two");
      doc.body.replaceChildren(next);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const bubble = doc.createElement("div");
      bubble.setAttribute("data-testid", "user-message");
      bubble.textContent = "fresh";
      next.append(bubble);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(seen.some((row) => row.includes("fresh"))).toBe(true);
      stop();
    }
  });

  it("sees a message after a nested list root is swapped, without a URL change", async () => {
    const dom = new JSDOM(
      `<div id="root"><div class="app"><main id="old"><div data-testid="user-message">old</div></main></div></div>`,
      { url: "https://claude.ai/chat/one" },
    );
    const doc = dom.window.document;
    const seen: string[] = [];
    const stop = watchThread(doc, () => claudeSelectors, () => {
      seen.push(readMessages(doc, claudeSelectors).map((message) => message.text).join("|"));
    });
    const app = doc.createElement("div");
    app.className = "app";
    const main = doc.createElement("main");
    const bubble = doc.createElement("div");
    bubble.setAttribute("data-testid", "user-message");
    bubble.textContent = "nested";
    main.append(bubble);
    app.append(main);
    doc.querySelector("#root")?.replaceChildren(app);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(seen.some((row) => row.includes("nested"))).toBe(true);
    stop();
  });

  it("reads the grown text of a streaming message and keeps its site id", async () => {
    const dom = new JSDOM(`<main><div data-testid="assistant-message" data-message-id="a1"><div class="markdown">QA partial</div></div></main>`, { url: "https://chatgpt.com/c/abc12345" });
    const doc = dom.window.document;
    const block = doc.querySelector("[data-message-id='a1']") as HTMLElement;
    const before = messageOnBlock(doc, claudeSelectors, block);
    const key = await stableMessageKey({ site: "chatgpt", url: doc.URL, text: before?.text ?? "", siteMessageId: before?.siteId });
    const body = block.querySelector(".markdown");
    if (body) body.textContent = "QA partial PLUS FINAL ANSWER";
    const after = messageOnBlock(doc, claudeSelectors, block);
    expect(after?.text).toBe("QA partial PLUS FINAL ANSWER");
    expect(after?.siteId).toBe("a1");
    const grown = await stableMessageKey({ site: "chatgpt", url: doc.URL, text: after?.text ?? "", siteMessageId: after?.siteId });
    expect(grown).toBe(key);
  });

  it("watches the message list, and the document body only when that list is missing", () => {
    const wrapped = new JSDOM(`<div id="thread"><div data-testid="user-message">one</div></div>`).window.document;
    const bare = { ...claudeSelectors, thread: [] };
    expect(findThread(wrapped, bare).id).toBe("thread");
    const marked = new JSDOM(`<main id="conversation"><div data-testid="user-message">one</div></main>`).window.document;
    expect(findThread(marked, claudeSelectors).id).toBe("conversation");
    const loose = new JSDOM(`<div data-testid="user-message">one</div>`).window.document;
    expect(findThread(loose, bare)).toBe(loose.body);
  });

  it("does not read a ChatGPT fixture", () => {
    const doc = fixture("chatgpt.html");
    const read = latestTurns(doc, claudeSelectors);
    expect(read.user).toBeNull();
    expect(read.assistant).toBeNull();
    expect(findComposer(doc, claudeSelectors)).toBeNull();
    expect(latestTurns(doc, chatgptSelectors).user?.text).toContain("ChatGPT");
  });
});
