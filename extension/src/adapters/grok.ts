import type { SiteSelectors } from "../shared/types";

/** Unconfirmed on the live site. One table, this site only. Selectors do not reuse the other sites. */
export const grokSelectors: SiteSelectors = {
  composer: ['textarea[aria-label="Ask Grok"]', '[data-testid="grok-composer"]'],
  composerBox: ["form.grok-composer", "form"],
  userMessage: ['[data-role="user"]', 'article[data-author="user"]'],
  assistantMessage: ['[data-role="assistant"]', 'article[data-author="assistant"]'],
  actionRow: ['[data-testid="grok-actions"]'],
  messageText: ["[data-message-content]", ".grok-message-text"],
  thread: ["main"],
};
