import type { SiteSelectors } from "../shared/types";

/** Unconfirmed on the live site. One table, this site only. */
export const claudeSelectors: SiteSelectors = {
  composer: ['div.ProseMirror[contenteditable="true"]', 'fieldset [contenteditable="true"][role="textbox"]'],
  composerBox: ["fieldset.composer", "fieldset", "div.ProseMirror"],
  userMessage: ['[data-testid="user-message"]'],
  assistantMessage: ['[data-testid="assistant-message"]', ".font-claude-response"],
  actionRow: ['[data-testid="message-actions"]', ".message-actions"],
  messageText: ["[data-message-content]", ".markdown", ".whitespace-pre-wrap"],
  thread: ["main", "[data-testid='conversation']"],
};
