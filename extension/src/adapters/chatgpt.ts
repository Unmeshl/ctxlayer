import type { SiteSelectors } from "../shared/types";

/**
 * Unconfirmed on the live site. One table, this site only.
 * Message id: `data-message-id`, read when the node has it.
 * chatgpt.html and chatgpt-fallback.html do not set it. They only have
 * `data-message-author-role`, which is the role, so those messages use the normalized-text hash.
 */
export const chatgptSelectors: SiteSelectors = {
  composer: ["#prompt-textarea", 'textarea[data-id="prompt-textarea"]', 'div#prompt-textarea[contenteditable="true"]'],
  composerBox: ["form.composer", "form"],
  userMessage: ['[data-message-author-role="user"]'],
  assistantMessage: ['[data-message-author-role="assistant"]'],
  actionRow: ['[data-testid="conversation-turn-actions"]', "[data-testid='message-actions']"],
  messageText: [".markdown", "[data-message-content]", ".whitespace-pre-wrap"],
  thread: ["main", "[data-testid='conversation-turns']"],
  messageId: ["data-message-id"],
  streaming: ["[data-testid='stop-button']", "[data-streaming]"],
};
