/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import { HttpError } from "../src/shared/errors";
import { MAX_AGE_MS } from "../src/raw/queue";
import { POST_COPY, waitingPopupLine, waitingToast } from "../src/domain/post-copy";
import { flushPostJobs } from "../src/background/actions";
import { postSurface, stepPost, type PostJob } from "../src/posts/job";
import { PostStore } from "../src/posts/store";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import { renderPopup } from "../src/ui/popup-view";

function job(over: Partial<PostJob> = {}): PostJob {
  return {
    key: "ext-1",
    externalId: "ext-1",
    extId: "ext-1",
    thread: "room-1",
    role: "user",
    raw: "raw text",
    summary: "A short summary of the message that is longer than sixty characters so the review trims it.",
    scope: "",
    layerId: "",
    site: "claude",
    path: "/chat",
    index: 2,
    generation: 0,
    enqueuedAt: 1_000,
    phase: "save",
    localId: null,
    pointer: null,
    status: "waiting",
    failReason: "",
    claimedAt: null,
    claimId: null,
    sentAt: null,
    ...over,
  };
}

describe("queued post job", () => {
  it("cancel removes the job before ingest and does not delete the saved raw turn", async () => {
    const posts = new PostStore(indexedDB, "cancel-posts");
    await posts.put(job({ phase: "ingest", localId: 4, pointer: {
      v: 1, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 4, msg_id_to: 4, sha256: "ab", scope: "personal", layer_id: "user:forge",
    } }));
    await posts.remove("ext-1");
    let ingest = 0;
    let deletedRaw = 0;
    const report = await flushPostJobs(
      { ...DEFAULT_SETTINGS, credential: "t", serverUrl: "http://127.0.0.1:9", thread: "room-1" },
      {
        posts,
        api: { ingestSummary: async () => { ingest += 1; return { id: 1, duplicate: false }; } },
        raw: {
          saveNow: async () => { deletedRaw += 1; return { localId: 1, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" }; },
          makePointer: async () => { throw new Error("no raw delete"); },
        },
      },
    );
    expect(await posts.list()).toEqual([]);
    expect(report.sent).toEqual([]);
    expect(ingest).toBe(0);
    expect(deletedRaw).toBe(0);
  });

  it("drops a job older than 24 hours without sending it", async () => {
    let calls = 0;
    const outcome = await stepPost(job({ enqueuedAt: 0 }), {
      now: MAX_AGE_MS + 1,
      put: async () => undefined,
      remove: async () => undefined,
      save: async () => {
        calls += 1;
        return { localId: 1, layerId: "user:forge", scope: "personal" };
      },
      pointer: async () => {
        throw new Error("no");
      },
      ingest: async () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
    expect(outcome.type).toBe("expired");
    expect(MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("stops on 401 and does not call the server again", async () => {
    let calls = 0;
    const deps = {
      now: 1_000,
      put: async () => undefined,
      remove: async () => undefined,
      save: async () => {
        calls += 1;
        throw new HttpError(401);
      },
      pointer: async () => {
        throw new Error("no");
      },
      ingest: async () => undefined,
    };
    const first = await stepPost(job(), deps);
    expect(first.type).toBe("failed");
    if (first.type === "failed") {
      const second = await stepPost(first.job, deps);
      expect(second.type).toBe("failed");
    }
    expect(calls).toBe(1);
  });

  it("shows the popup count and the queued sentences", () => {
    expect(waitingToast("studio-chat")).toBe("Not posted yet. Can’t reach ctxlayer. It will post to studio-chat when the connection is back.");
    expect(POST_COPY.waitingPill).toBe("◷ Waiting to post");
    expect(POST_COPY.canceledToast).toBe("Canceled. Nothing was posted.");
    expect(waitingPopupLine(2)).toBe("2 waiting to post · will send when ctxlayer is back");
    const popup = renderPopup({
      kind: "default",
      room: "room-1",
      rooms: ["room-1"],
      agent: "forge",
      host: "claude.ai",
      updatedLabel: "",
      lastConnectedLabel: "",
      waitingCount: 2,
      waitingPosts: [{ key: "ext-1", preview: job().summary, site: "claude", at: Date.UTC(2026, 11, 10, 17, 4) }],
    });
    expect(popup.querySelector("#waiting-row")?.textContent).toContain("2 waiting to post · will send when ctxlayer is back");
    expect(popup.querySelector("#review-posts")?.textContent).toBe("Review");
    expect(popup.querySelector("[data-cancel-post='ext-1']")?.textContent).toBe("Cancel");
    expect(popup.textContent).not.toContain(job().summary.slice(60));
    expect(postSurface({ ingested: true, job: job() })).toBe("queued");
    expect(postSurface({ ingested: true, job: null })).toBe("already");
  });
});
