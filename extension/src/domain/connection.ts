import { DEFAULT_STORE_URL } from "../shared/settings";
import type { LayerScope } from "../shared/types";

export const DEFAULT_SERVER = DEFAULT_STORE_URL;

/** Spec test: one has-new on the chosen room. ctx-local forwards it and always sets agent. */
export const CONNECTION_PROBE_PATH = "/v1/has-new";

export interface ServerLayer {
  layerId: string;
  scope: LayerScope;
}

export type ProbeResult =
  | ({ state: "connected"; agent: string; checkedAt: number } & ServerLayer)
  | { state: "unreachable"; host: string }
  | { state: "rejected" }
  | { state: "wrong-room" }
  | { state: "other"; status: number };

export function validateServerUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw) return "Enter the server address.";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Use an address like http://127.0.0.1:8793.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "Use an address like http://127.0.0.1:8793.";
  }
  if (url.protocol === "http:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    return "Use https for a server that isn't on this computer.";
  }
  return null;
}

/** Trim the ends. Inner whitespace is an error. Returns the value to send. */
export function validateToken(value: string): { token: string; error: string | null } {
  const token = value.trim();
  if (!token) return { token: "", error: "Paste your agent token." };
  if (/\s/.test(token)) return { token, error: "The token can't contain spaces." };
  return { token, error: null };
}

export function isDefaultServer(value: string): boolean {
  try {
    const url = new URL(value.trim());
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && port === "8793";
  } catch {
    return false;
  }
}

export function unreachableMessage(host: string): string {
  return `Can't reach ctxlayer at ${host}. Check that ctx-local is running.`;
}

export function hostPort(value: string): string {
  const url = new URL(value);
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

export function savedTokenLine(last4: string): string {
  return `Token saved on this device only · ends in …${last4}`;
}

export function connectedLine(agent: string, checkedAt: number): string {
  const clock = new Date(checkedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `Connected as ${agent} · checked ${clock}`;
}

export function shouldSaveConnection(result: ProbeResult): boolean {
  return result.state === "connected";
}

/** Save and test stays available when a token is already saved, so the URL can be rechecked without Replace. */
export function canTestConnection(input: { url: string; token: string; savedToken: boolean }): boolean {
  if (validateServerUrl(input.url) != null) return false;
  if (input.savedToken) return true;
  return validateToken(input.token).error == null;
}

/** layer_id and scope from a has-new (or save) body. Missing fields stay empty so the request can omit them. */
export function layerFromServer(data: unknown): ServerLayer {
  if (!data || typeof data !== "object") return { layerId: "", scope: "" };
  const row = data as { layer_id?: unknown; scope?: unknown };
  const scope = row.scope === "org" || row.scope === "team" || row.scope === "personal" ? row.scope : "";
  return { layerId: typeof row.layer_id === "string" ? row.layer_id : "", scope };
}

export async function probeServer(input: {
  url: string;
  token: string;
  room: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: number;
}): Promise<ProbeResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = input.url.replace(/\/+$/, "");
  let host = "the server";
  try {
    host = hostPort(base);
  } catch {
    host = "the server";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 5000);
  try {
    const response = await fetchImpl(`${base}${CONNECTION_PROBE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.token}`,
        connection: "close",
      },
      body: JSON.stringify({ thread: input.room }),
      signal: controller.signal,
    });
    if (response.status === 401) return { state: "rejected" };
    if (response.status === 403) return { state: "wrong-room" };
    if (response.status === 502 || response.status === 503) return { state: "unreachable", host };
    if (!response.ok) return { state: "other", status: response.status };
    let agent = "";
    let layer: ServerLayer = { layerId: "", scope: "" };
    try {
      const data = (await response.json()) as { agent?: unknown };
      if (typeof data.agent === "string") agent = data.agent;
      layer = layerFromServer(data);
    } catch {
      agent = "";
    }
    return { state: "connected", agent, checkedAt: input.now ?? Date.now(), ...layer };
  } catch {
    return { state: "unreachable", host };
  } finally {
    clearTimeout(timer);
  }
}
