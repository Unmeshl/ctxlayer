import { formatClock } from "./format";
import type { SiteId } from "../shared/types";

export type SiteCheckState = "off" | "found" | "missing" | "unchecked";

/**
 * The options switch is the saved setting and the site permission.
 * Open tabs do not change it. Closing every tab leaves a granted site on.
 */
export function siteSwitchOn(stored: boolean, permitted: boolean): boolean {
  return stored && permitted;
}

export function displayedSites(
  stored: Record<SiteId, boolean>,
  permitted: Record<SiteId, boolean>,
): Record<SiteId, boolean> {
  return {
    claude: siteSwitchOn(stored.claude, permitted.claude),
    chatgpt: siteSwitchOn(stored.chatgpt, permitted.chatgpt),
    grok: siteSwitchOn(stored.grok, permitted.grok),
  };
}

/** Persist only the user's choice. A missing tab is not an off switch. */
export function withSite(sites: Record<SiteId, boolean>, site: SiteId, on: boolean): Record<SiteId, boolean> {
  return { ...sites, [site]: on };
}

export interface SiteStatusPart {
  text: string;
  href?: string;
}

export interface SiteStatus {
  tone: "muted" | "warn";
  parts: SiteStatusPart[];
  text: string;
}

/** Sub-line under a site switch. "Not found" is only a real check that failed. */
export function describeSite(input: {
  on: boolean;
  check: SiteCheckState;
  host: string;
  at?: number | null;
  fresh?: boolean;
}): SiteStatus {
  if (!input.on || input.check === "off") {
    return line("muted", [{ text: "Off · extension does nothing on this site" }]);
  }
  if (input.check === "missing") {
    return line("warn", [{ text: "Prompt box not found · the page may have changed" }]);
  }
  if (input.check === "found") {
    const when = input.fresh || input.at == null ? "just now" : formatClock(new Date(input.at));
    return line("muted", [{ text: `Prompt box found · checked ${when}` }]);
  }
  return line("muted", [
    { text: "On · open " },
    { text: input.host, href: `https://${input.host}/` },
    { text: " to check" },
  ]);
}

function line(tone: SiteStatus["tone"], parts: SiteStatusPart[]): SiteStatus {
  return { tone, parts, text: parts.map((part) => part.text).join("") };
}
