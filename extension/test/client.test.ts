import { describe, expect, it, vi } from "vitest";
import { CtxApi } from "../src/api/client";
import { HttpError } from "../src/shared/errors";
import { withRetry } from "../src/api/retry";
import { loadInsertPreview, postPrefill, sendApprovedPost } from "../src/background/actions";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { Settings } from "../src/shared/types";
import type { RawStore } from "../src/raw/client";

const TOKEN = "test-agent-credential";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("retry", () => {
  it("retries a 503 and does not retry a 401", async () => {
    let calls = 0;
    const value = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new HttpError(503);
        return "ok";
      },
      { sleep: async () => undefined, isRetryable: (error) => error instanceof HttpError && error.status >= 500 },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    await expect(
      withRetry(async () => {
        throw new HttpError(401);
      }, { attempts: 3, sleep: async () => undefined, isRetryable: (error) => error instanceof HttpError && error.status >= 500 }),
    ).rejects.toThrow("401");
  });
});

describe("ctxlayer client", () => {
  it("sends the bearer token and never puts it in an error", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ count: 2, agent: "ada" }));
    const api = new CtxApi({ base: "http://127.0.0.1:9", token: TOKEN, fetchImpl: fetchMock as typeof fetch, sleep: async () => undefined });
    expect(await api.hasNew("room-1")).toEqual({ count: 2, agent: "ada" });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    fetchMock.mockImplementation(async () => new Response(TOKEN, { status: 500 }));
    await expect(api.hasNew("room-1")).rejects.toThrow("ctxlayer request failed (500)");
    await expect(api.hasNew("room-1")).rejects.not.toThrow(TOKEN);
  });

  it("refuses to post a full raw body and does not call commit while loading a preview", async () => {
    const tail = "RAW_TAIL_DO_NOT_UPLOAD_9f3c";
    const raw = `${"word ".repeat(80)}${tail}`;
    const approved = postPrefill("assistant", raw);
    expect(approved).not.toContain(tail);
    let ingest = "";
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      ingest = String(init?.body ?? "");
      return jsonResponse({ id: 4, duplicate: false });
    });
    const api = new CtxApi({ base: "http://127.0.0.1:9", token: TOKEN, fetchImpl: fetchMock as typeof fetch, sleep: async () => undefined });
    const saved: string[] = [];
    const rawStore = {
      save: async (message: { body: string }) => {
        saved.push(message.body);
        return { accepted: true, duplicate: false, blocked: false, reason: "" as const, queued: false };
      },
    };
    const settings: Settings = { ...DEFAULT_SETTINGS, credential: TOKEN, apiBase: "http://127.0.0.1:9", storeUrl: "http://127.0.0.1:8793", thread: "room-1", deviceId: "dev" };
    await sendApprovedPost(settings, { raw, approved, role: "assistant", extId: "e1", externalId: "ext-1" }, { api, raw: rawStore as unknown as Pick<RawStore, "save"> });
    expect(saved).toEqual([raw]);
    expect(ingest).not.toContain(tail);
    expect(ingest).toContain("pointer");
    expect(ingest).not.toContain(TOKEN);

    const commit = vi.fn();
    const previewApi = {
      context: async () => ({ last_id: 1, version: 1, needs_summary: false, summary: "Sum", messages: [{ id: 1, author: "ada", body: "Hi", when: "11:52" }] }),
      commit,
    };
    const preview = await loadInsertPreview(previewApi, settings, new Date("2026-12-10T17:04:00Z"));
    expect(commit).not.toHaveBeenCalled();
    expect(preview.draft?.text).toContain("Summary: Sum");
    expect(preview.draft?.text).toContain("[ada 11:52] Hi");
    expect(preview.draft?.text).toContain("[End room context]");
  });
});
