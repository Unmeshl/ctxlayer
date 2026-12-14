/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderPopup } from "../src/ui/popup-view";

describe("popup copy", () => {
  it("uses the signed-out, empty, and site-changed sentences from the spec", () => {
    const signedOut = renderPopup({
      kind: "signedout",
      room: "",
      rooms: [],
      agent: "",
      host: "",
      updatedLabel: "",
      lastConnectedLabel: "",
    });
    expect(signedOut.textContent).toContain("You’re signed out");
    expect(signedOut.textContent).toContain("Sign in to read and post in your room. Nothing is sent until you do.");
    expect(signedOut.querySelector("#primary")?.textContent).toBe("Sign in");
    expect(signedOut.querySelector("#settings")?.getAttribute("data-target")).toBe("connection");

    const empty = renderPopup({
      kind: "empty",
      room: "",
      rooms: ["product-room"],
      agent: "",
      host: "claude.ai",
      updatedLabel: "12:04 PM",
      lastConnectedLabel: "",
    });
    expect(empty.querySelector("#primary")?.textContent).toBe("Choose a room");
    const options = [...empty.querySelectorAll("#room option")].map((option) => option.textContent);
    expect(options.at(-1)).toBe("Other room…");
    expect(options.filter((label) => label === "product-room")).toHaveLength(1);
    const bare = renderPopup({ kind: "empty", room: "", rooms: [], agent: "", host: "", updatedLabel: "", lastConnectedLabel: "" });
    expect(bare.textContent).not.toContain("product-room");
    expect([...bare.querySelectorAll("#room option")].map((option) => option.textContent)).toEqual(["Choose a room", "Other room…"]);
    expect(empty.textContent).toContain("Nothing is posted unless you choose.");
    expect(empty.textContent).toContain("Updated 12:04 PM");

    const changed = renderPopup({
      kind: "dom",
      room: "product-room",
      rooms: ["product-room"],
      agent: "ada",
      host: "claude.ai",
      updatedLabel: "12:04 PM",
      lastConnectedLabel: "11:58 AM",
    });
    expect(changed.textContent).toContain("Can’t find the prompt box");
    expect(changed.querySelector("#primary")?.textContent).toBe("Copy room context");
    expect(changed.textContent).toContain("ada");
    expect(changed.textContent).toContain("ctxlayer extension");
  });
});

describe("options copy", () => {
  it("includes the six sections and the auto-save line defaulting to off", () => {
    const html = readFileSync(path.join(process.cwd(), "src/options/options.html"), "utf8");
    for (const heading of ["Account", "Room", "Sites", "Room context", "Posting", "Privacy"]) {
      expect(html).toContain(`>${heading}<`);
    }
    expect(html).toContain("Save every turn");
    expect(html).toContain("Offer a fresh chat when a chat gets long");
    expect(html).toContain('id="autosave"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("Off by default. When on, each finished turn is saved to your room without a preview:");
    expect(html).toContain('id="privacy" type="button" hidden');
    expect(html).toContain('id="app" type="button" hidden');
    expect(html).toContain("Open ctxlayer app");
    expect(html).not.toContain("Off. When on, you still see a short preview before anything is posted.");
    expect(html).toContain("The summary of a message you post, after you preview it; or, if you turn on Save every turn, the summary of each finished turn.");
    expect(html).toContain("Anything you didn’t approve or turn on.");
    expect(html).toContain("Remove the key, settings and posted history from this browser? This doesn’t delete anything in your room.");
  });
});
