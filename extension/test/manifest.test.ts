import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("manifest permissions", () => {
  it("allows only the raw store port and asks for the three chat sites", () => {
    const manifest = JSON.parse(readFileSync(path.join(process.cwd(), "src/manifest.json"), "utf8"));
    expect(manifest.host_permissions).toEqual(["http://127.0.0.1:8793/*"]);
    expect(manifest.optional_host_permissions).toEqual([
      "https://claude.ai/*",
      "https://chatgpt.com/*",
      "https://grok.com/*",
    ]);
    const text = JSON.stringify(manifest);
    expect(text).not.toContain("https://*/*");
    expect(text).not.toContain("http://*/*");
    expect(text).not.toContain("http://localhost/*");
  });
});