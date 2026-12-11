import type { SiteSelectors } from "../shared/types";

/**
 * Unconfirmed on the live site. One table, this site only. Selectors do not reuse the other sites.
 * Message id: `data-message-id`, read when the node has it.
 * grok.html only has `data-author`, and grok-fallback.html only has `data-role`.
 * Neither is a message id, so those messages use the normalized-text hash.
 */
export const grokSelectors: SiteSelectors = {
  composer: ['textarea[aria-label="Ask Grok"]', '[data-testid="grok-composer"]'],
  composerBox: ["form.grok-composer", "form"],
  userMessage: ['[data-role="user"]', 'article[data-author="user"]'],
  assistantMessage: ['[data-role="assistant"]', 'article[data-author="assistant"]'],
  actionRow: ['[data-testid="grok-actions"]'],
  messageText: ["[data-message-content]", ".grok-message-text"],
  thread: ["main"],
  messageId: ["data-message-id"],
  streaming: ["[data-testid='stop-generating']", "[aria-label='Stop']"],
};
