import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  canTestConnection,
  connectedLine,
  isDefaultServer,
  savedTokenLine,
  shouldSaveConnection,
  validateServerUrl,
  validateToken,
} from "../src/domain/connection";

const token = "agent-token-value-9f3c";

describe("connection validation", () => {
  it("starts empty of a token and prefilled with the default server", () => {
    const html = readFileSync(path.join(process.cwd(), "src/options/options.html"), "utf8");
    expect(html.indexOf(">Connection<")).toBeLessThan(html.indexOf(">Account<"));
    expect(html).toContain('value="http://127.0.0.1:8793"');
    expect(html).toContain("Where ctx-local is running. Leave as is unless you moved it.");
    expect(html).toContain('placeholder="Paste your agent token"');
    expect(html).toContain("From your ctxlayer agent settings. Sent only to the server above.");
    expect(html).toContain("Save and test");
    expect(html).toContain("Connect to ctxlayer first.");
    expect(html).toContain('id="conn-blocked" role="status"');
    expect(validateServerUrl("")).toBe("Enter the server address.");
    expect(validateToken("")).toEqual({ token: "", error: "Paste your agent token." });
  });

  it("rejects a bad address, plain http off this computer, and a token with spaces", () => {
    expect(validateServerUrl("not a url")).toBe("Use an address like http://127.0.0.1:8793.");
    expect(validateServerUrl("ftp://127.0.0.1:8793")).toBe("Use an address like http://127.0.0.1:8793.");
    expect(validateServerUrl("http://example.com")).toBe("Use https for a server that isn't on this computer.");
    expect(validateServerUrl("http://127.0.0.1:8793")).toBeNull();
    expect(validateServerUrl("http://localhost:8793")).toBeNull();
    expect(validateServerUrl("https://ctx.example")).toBeNull();
    expect(validateToken("  " + token + "  ")).toEqual({ token, error: null });
    expect(validateToken("ab cd")).toEqual({ token: "ab cd", error: "The token can't contain spaces." });
    expect(isDefaultServer("http://127.0.0.1:8793")).toBe(true);
    expect(isDefaultServer("http://127.0.0.1:8794")).toBe(false);
  });

  it("shows only the last 4 after save and never the rest of the token", () => {
    const line = savedTokenLine(token.slice(-4));
    expect(line).toBe("Token saved on this device only · ends in …9f3c");
    expect(line).not.toContain(token.slice(0, -4));
    expect(shouldSaveConnection({ state: "connected", agent: "", checkedAt: 1, layerId: "", scope: "" })).toBe(true);
    expect(canTestConnection({ url: "http://127.0.0.1:8793", token: "", savedToken: true })).toBe(true);
    expect(canTestConnection({ url: "http://example.com", token: "", savedToken: true })).toBe(false);
    expect(canTestConnection({ url: "http://127.0.0.1:8793", token: "", savedToken: false })).toBe(false);
    expect(canTestConnection({ url: "http://127.0.0.1:8793", token, savedToken: false })).toBe(true);
    expect(shouldSaveConnection({ state: "rejected" })).toBe(false);
    expect(shouldSaveConnection({ state: "wrong-room" })).toBe(false);
    expect(shouldSaveConnection({ state: "unreachable", host: "127.0.0.1:8793" })).toBe(false);
    const clock = connectedLine("ada", Date.UTC(2026, 11, 10, 17, 4));
    expect(clock.startsWith("Connected as ada · checked ")).toBe(true);
  });
});
