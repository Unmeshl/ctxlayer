import { DEFAULT_STORE_URL } from "../shared/settings";

export const DEFAULT_SERVER = DEFAULT_STORE_URL;

/** Bearer check on ctx-local. http_server.py has no /v1/has-new; /v1/search is what checks the token. */
export const CONNECTION_PROBE_PATH = "/v1/search";

export type ProbeResult =
  | { state: "connected"; agent: string; checkedAt: number }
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
      body: JSON.stringify({ query: "ctxlayer", thread: input.room, k: 1 }),
      signal: controller.signal,
    });
    if (response.status === 401) return { state: "rejected" };
    if (response.status === 403) return { state: "wrong-room" };
    if (!response.ok) return { state: "other", status: response.status };
    let agent = "";
    try {
      const data = (await response.json()) as { agent?: unknown };
      if (typeof data.agent === "string") agent = data.agent;
    } catch {
      agent = "";
    }
    return { state: "connected", agent, checkedAt: input.now ?? Date.now() };
  } catch {
    let host = "the server";
    try {
      host = hostPort(base);
    } catch {
      host = "the server";
    }
    return { state: "unreachable", host };
  } finally {
    clearTimeout(timer);
  }
}
