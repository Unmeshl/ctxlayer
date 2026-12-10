/** @vitest-environment jsdom */
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { chatgptSelectors } from "../src/adapters/chatgpt";
import { claudeSelectors } from "../src/adapters/claude";
import { grokSelectors } from "../src/adapters/grok";
import { readMessages } from "../src/adapters/read";
import { messageRef, resetMessageRefCounts } from "../src/domain/message-ref";
import { MOUNT_DEBOUNCE_MS, clearPostingPill, nextPillTrack, postPillReady } from "../src/domain/post-ready";
import type { SiteSelectors } from "../src/shared/types";

function thread(selectors: SiteSelectors, markup: string): Document {
  const filler = Array.from({ length: 400 }, (_, i) => `<span class="chrome">filler ${i}</span>`).join("");
  return new JSDOM(`<main>${filler}${markup}</main>`, { url: "https://example.com/chat/11111111-2222-4333-8444-555555555555" }).window.document;
}

const claude = thread(
  claudeSelectors,
  `${Array.from({ length: 10 }, (_, i) => `<div data-testid="user-message">user ${i}</div>`).join("")}<div data-testid="assistant-message"><div class="font-claude-response">assistant</div></div>`,
);
const chatgpt = thread(
  chatgptSelectors,
  `${Array.from({ length: 10 }, (_, i) => `<div data-message-author-role="user"><div class="markdown">user ${i}</div></div>`).join("")}<div data-message-author-role="assistant"><div class="markdown">assistant</div></div>`,
);
const grok = thread(
  grokSelectors,
  `${Array.from({ length: 10 }, (_, i) => `<article data-author="user"><div class="grok-message-text">user ${i}</div></article>`).join("")}<article data-author="assistant"><div class="grok-message-text">assistant</div></article>`,
);

describe("stale confirm", () => {
  it("clears Posting… when the preview has to be built again", () => {
    const pill = document.createElement("button");
    pill.setAttribute("disabled", "true");
    pill.setAttribute("aria-busy", "true");
    pill.classList.add("busy");
    pill.textContent = "Posting…";
    clearPostingPill(pill);
    pill.replaceChildren(document.createTextNode("Post to room"));
    expect(pill.hasAttribute("disabled")).toBe(false);
    expect(pill.hasAttribute("aria-busy")).toBe(false);
    expect(pill.classList.contains("busy")).toBe(false);
    expect(pill.textContent).toBe("Post to room");
  });
});

describe("settled pill latency", () => {
  for (const [name, doc, selectors] of [
    ["claude", claude, claudeSelectors],
    ["chatgpt", chatgpt, chatgptSelectors],
    ["grok", grok, grokSelectors],
  ] as const) {
    it(`shows a settled non-last ${name} message in under 500ms`, async () => {
      resetMessageRefCounts();
      const started = performance.now();
      const messages = readMessages(doc, selectors);
      const peers = messages.map((message) => ({ element: message.block, text: message.text }));
      await Promise.all(messages.map((message) => messageRef(message.block, {
        site: name,
        url: doc.URL,
        siteMessageId: message.siteId,
        text: message.text,
        role: message.role,
        peers,
      })));
      const elapsed = performance.now() - started;
      const users = messages.filter((message) => message.role === "user");
      expect(users.length).toBe(10);
      const track = nextPillTrack(undefined, users[0]?.text ?? "", started);
      expect(postPillReady(track, started, false, false)).toBe(true);
      expect(elapsed + MOUNT_DEBOUNCE_MS).toBeLessThan(500);
    });
  }
});
