import type { Settings, SiteId, SiteSelectors } from "./types";

export const STORAGE_KEY = "ctxlayer.settings";
export const POSTED_KEY = "ctxlayer.posted";
export const SELECTOR_KEY = "ctxlayer.selectors";
export const DEFAULT_STORE_URL = "http://127.0.0.1:8793";
export const POST_CAP = 1200;
export const POSTED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_SETTINGS: Settings = {
  credential: "",
  apiBase: "",
  thread: "",
  storeUrl: DEFAULT_STORE_URL,
  sites: { claude: false, chatgpt: false, grok: false },
  deviceId: "",
  storeId: "ctx-local",
  layerId: "web",
  scope: "personal",
  cap: 2000,
  autoSave: false,
  agent: "",
  lastConnectedAt: null,
  lastUpdatedAt: null,
};

export function mergeSettings(stored: unknown): Settings {
  const row = stored && typeof stored === "object" ? (stored as Partial<Settings>) : {};
  const sites = (row.sites && typeof row.sites === "object" ? row.sites : {}) as Partial<Settings["sites"]>;
  const cap = row.cap === 1000 || row.cap === 2000 || row.cap === 4000 ? row.cap : 2000;
  return {
    ...DEFAULT_SETTINGS,
    credential: typeof row.credential === "string" ? row.credential : "",
    apiBase: typeof row.apiBase === "string" ? row.apiBase.replace(/\/+$/, "") : "",
    thread: typeof row.thread === "string" ? row.thread : "",
    storeUrl:
      typeof row.storeUrl === "string" && row.storeUrl
        ? row.storeUrl.replace(/\/+$/, "")
        : DEFAULT_STORE_URL,
    sites: {
      claude: Boolean(sites.claude),
      chatgpt: Boolean(sites.chatgpt),
      grok: Boolean(sites.grok),
    },
    deviceId: typeof row.deviceId === "string" ? row.deviceId : "",
    storeId: typeof row.storeId === "string" && row.storeId ? row.storeId : DEFAULT_SETTINGS.storeId,
    layerId: typeof row.layerId === "string" && row.layerId ? row.layerId : DEFAULT_SETTINGS.layerId,
    scope: row.scope === "org" || row.scope === "team" || row.scope === "personal" ? row.scope : "personal",
    cap,
    autoSave: row.autoSave === true,
    agent: typeof row.agent === "string" ? row.agent : "",
    lastConnectedAt: typeof row.lastConnectedAt === "number" ? row.lastConnectedAt : null,
    lastUpdatedAt: typeof row.lastUpdatedAt === "number" ? row.lastUpdatedAt : null,
  };
}

export function assertSeparateStores(apiBase: string, storeUrl: string): void {
  if (!apiBase) return;
  let api: URL;
  let store: URL;
  try {
    api = new URL(apiBase);
    store = new URL(storeUrl);
  } catch {
    throw new Error("invalid-url");
  }
  if (api.origin === store.origin) {
    throw new Error("raw store URL must not be the ctxlayer server");
  }
}

export function applySelectorOverrides(
  base: SiteSelectors,
  override: Partial<SiteSelectors> | undefined,
): SiteSelectors {
  if (!override) return base;
  const next = { ...base };
  (Object.keys(base) as (keyof SiteSelectors)[]).forEach((key) => {
    const value = override[key];
    if (Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim())) {
      next[key] = value;
    }
  });
  return next;
}

export function siteIdFromHost(host: string): SiteId | null {
  if (host === "claude.ai" || host.endsWith(".claude.ai")) return "claude";
  if (host === "chatgpt.com" || host.endsWith(".chatgpt.com")) return "chatgpt";
  if (host === "grok.com" || host.endsWith(".grok.com")) return "grok";
  return null;
}

export interface PostedRecord {
  at: number;
  externalId: string;
  generation: number;
}

export function prunePosted(records: Record<string, PostedRecord>, now: number): Record<string, PostedRecord> {
  const next: Record<string, PostedRecord> = {};
  for (const [key, value] of Object.entries(records)) {
    if (value && typeof value.at === "number" && now - value.at < POSTED_TTL_MS) next[key] = value;
  }
  return next;
}
