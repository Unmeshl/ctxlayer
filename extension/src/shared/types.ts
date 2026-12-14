export type SiteId = "claude" | "chatgpt" | "grok";

export const SITE_HOST: Record<SiteId, string> = {
  claude: "claude.ai",
  chatgpt: "chatgpt.com",
  grok: "grok.com",
};

export interface Turn {
  role: "user" | "assistant";
  text: string;
  extId: string;
  order: number;
  index: number;
}

export type LayerScope = "" | "org" | "team" | "personal";

export interface Settings {
  credential: string;
  /** The Connection card's server. Raw saves and room calls both use it. */
  serverUrl: string;
  /** Room. The UI says "room"; the API field is the thread id. */
  thread: string;
  sites: Record<SiteId, boolean>;
  deviceId: string;
  storeId: string;
  /** Empty until has-new reports one. An empty value is omitted on save. */
  layerId: string;
  /** Empty until has-new reports one. */
  scope: LayerScope;
  /** Typed rooms that passed has-new. Newest first, at most 10. */
  recentRooms: string[];
  /** Characters inserted at once. Default 2,000. */
  cap: 1000 | 2000 | 4000;
  /** Legacy field. v1.7 ignores it; Save every turn does not turn on from it. */
  autoSave: boolean;
  /** Save every finished turn, off until the user confirms. */
  saveEveryTurn: boolean;
  /** The first-time confirm has been accepted on this profile. */
  saveEveryTurnConfirmed: boolean;
  /** When Save every turn was last turned on. Turns that finished earlier are not saved. */
  saveEveryTurnSince: number | null;
  /** Offer a fresh chat when a chat gets long. Default on. */
  offerFreshChat: boolean;
  /** Identity returned by the server. Empty until has-new provides it. */
  agent: string;
  lastConnectedAt: number | null;
  lastUpdatedAt: number | null;
  checkedAt: number | null;
}

export interface RawPointer {
  v: 1;
  store_id: string;
  device_id: string;
  thread: string;
  msg_id_from: number;
  msg_id_to: number;
  sha256: string;
  scope: "org" | "team" | "personal";
  layer_id: string;
}

export interface ContextMessage {
  id: number;
  author: string;
  body: string;
  is_new?: boolean;
  when?: string;
}

export interface ContextSlice {
  last_id: number;
  version: number;
  needs_summary: boolean;
  summary: string;
  messages: ContextMessage[];
}

export interface SiteSelectors {
  composer: string[];
  composerBox: string[];
  userMessage: string[];
  assistantMessage: string[];
  actionRow: string[];
  messageText: string[];
  /** Message list root. The page watches this for new messages. Unconfirmed on the live site. */
  thread?: string[];
  /**
   * Attributes that hold the site's own message id, first match wins.
   * Checked against the fixtures in extension/test/fixtures. See each adapter.
   */
  messageId?: string[];
  /** Present while the site is still writing this answer. Unconfirmed on the live site. */
  streaming?: string[];
}
