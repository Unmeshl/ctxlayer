import { serverBase } from "../posts/store";
import { normalizeRoomName, validateRoomName, RECENT_LIMIT } from "../domain/rooms";
import type { Settings, SiteId, SiteSelectors } from "./types";

export const STORAGE_KEY = "ctxlayer.settings";
export const POSTED_KEY = "ctxlayer.posted";
export const SELECTOR_KEY = "ctxlayer.selectors";
export const DEFAULT_STORE_URL = "http://127.0.0.1:8793";
export const POST_CAP = 1200;
export const POSTED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_SETTINGS: Settings = {
  credential: "",
  serverUrl: DEFAULT_STORE_URL,
  thread: "",
  sites: { claude: false, chatgpt: false, grok: false },
  deviceId: "",
  storeId: "ctx-local",
  layerId: "",
  scope: "",
  recentRooms: [],
  cap: 2000,
  autoSave: false,
  saveEveryTurn: false,
  saveEveryTurnConfirmed: false,
  saveEveryTurnSince: null,
  offerFreshChat: true,
  agent: "",
  lastConnectedAt: null,
  lastUpdatedAt: null,
  checkedAt: null,
};

export function mergeSettings(stored: unknown): Settings {
  const row = stored && typeof stored === "object" ? (stored as Partial<Settings>) : {};
  const sites = (row.sites && typeof row.sites === "object" ? row.sites : {}) as Partial<Settings["sites"]>;
  const cap = row.cap === 1000 || row.cap === 2000 || row.cap === 4000 ? row.cap : 2000;
  const legacy = row as Partial<Settings> & { apiBase?: unknown; storeUrl?: unknown };
  return {
    ...DEFAULT_SETTINGS,
    credential: typeof row.credential === "string" ? row.credential : "",
    serverUrl: storedServer(legacy),
    thread: typeof row.thread === "string" ? row.thread : "",
    sites: {
      claude: Boolean(sites.claude),
      chatgpt: Boolean(sites.chatgpt),
      grok: Boolean(sites.grok),
    },
    deviceId: typeof row.deviceId === "string" ? row.deviceId : "",
    storeId: typeof row.storeId === "string" && row.storeId ? row.storeId : DEFAULT_SETTINGS.storeId,
    layerId: typeof row.layerId === "string" ? row.layerId : "",
    scope: row.scope === "org" || row.scope === "team" || row.scope === "personal" ? row.scope : "",
    recentRooms: recentList(row.recentRooms),
    cap,
    autoSave: false,
    saveEveryTurn: row.saveEveryTurn === true,
    saveEveryTurnConfirmed: row.saveEveryTurnConfirmed === true,
    saveEveryTurnSince: typeof row.saveEveryTurnSince === "number" ? row.saveEveryTurnSince : null,
    offerFreshChat: row.offerFreshChat !== false,
    agent: typeof row.agent === "string" ? row.agent : "",
    lastConnectedAt: typeof row.lastConnectedAt === "number" ? row.lastConnectedAt : null,
    lastUpdatedAt: typeof row.lastUpdatedAt === "number" ? row.lastUpdatedAt : null,
    checkedAt: typeof row.checkedAt === "number" ? row.checkedAt : null,
  };
}

function recentList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = normalizeRoomName(item);
    if (validateRoomName(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length === RECENT_LIMIT) break;
  }
  return out;
}

function storedServer(row: { serverUrl?: unknown; storeUrl?: unknown; apiBase?: unknown }): string {
  for (const value of [row.serverUrl, row.storeUrl, row.apiBase]) {
    if (typeof value === "string" && value.trim()) return serverBase(value);
  }
  return DEFAULT_STORE_URL;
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
  site?: string;
  path?: string;
  index?: number;
  role?: string;
  raw?: string;
}

export function prunePosted(records: Record<string, PostedRecord>, now: number): Record<string, PostedRecord> {
  const next: Record<string, PostedRecord> = {};
  for (const [key, value] of Object.entries(records)) {
    if (value && typeof value.at === "number" && now - value.at < POSTED_TTL_MS) next[key] = value;
  }
  return next;
}
