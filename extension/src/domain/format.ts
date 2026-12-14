import { normalizeMessageText } from "./external-id";
import type { ContextMessage } from "../shared/types";

export interface InsertDraft {
  text: string;
  total: number;
  used: number;
  trimmed: boolean;
  empty: boolean;
  summary: string;
  messages: { author: string; when: string; body: string }[];
  timeLabel: string;
}

/**
 * Every one of these ends a line. Continuation lines are indented, so none of
 * them can start a column-0 header or marker. `\r\n` is one break.
 */
const LINE_TERMINATOR = /\r\n|[\n\r\u2028\u2029\u0085\u000B\u000C\u001C-\u001E]/;

/** Line terminators plus the other C0, DEL, and C1 controls. U+2028 and U+2029 are not controls. */
const HEADER_BREAK = /\r\n|[\u0000-\u001F\u007F\u0080-\u009F\u2028\u2029]/g;

/** Lines after the first sit two spaces in, so a body cannot forge a column-0 header or marker. */
export function indentBodyLines(text: string): string {
  const lines = text.split(LINE_TERMINATOR);
  return lines.map((line, index) => (index === 0 ? line : `  ${line}`)).join("\n");
}

/** A header field on one line: breaks and controls become a space, then spaces collapse. */
export function oneLine(value: string): string {
  return (value ?? "").replace(HEADER_BREAK, " ").replace(/ +/g, " ").trim();
}

/**
 * Author header. One line, at most 64 code points, blank becomes "unknown".
 * Brackets are removed after that, so the name cannot close the header early.
 * A name that is only brackets is blank, and becomes "unknown".
 */
function takeCodePoints(value: string, max: number): string {
  let out = "";
  let count = 0;
  for (const char of value) {
    if (count === max) break;
    out += char;
    count += 1;
  }
  return out;
}

export function authorField(value: string): string {
  const normalized = takeCodePoints(oneLine(value), 64).trim() || "unknown";
  return normalized.replace(/[\[\]]/g, "").trim() || "unknown";
}

const ZERO_WIDTH = /[\u200B\u200C\u200D\uFEFF\u2060]/g;

/** Marker check ignores case, NBSP, and zero-width characters. */
function headerForgesMarker(header: string): boolean {
  const flat = header.replace(ZERO_WIDTH, "").replace(/\s+/g, " ").trim().toLowerCase();
  return flat.startsWith("[end room context]") || flat.startsWith("[room context");
}

export function formatClock(date: Date): string {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/**
 * Plain-text block inserted into the prompt. Summary is always kept.
 * Newest messages fill whatever room is left under the cap.
 */
export function formatInsert(input: {
  room: string;
  timeLabel: string;
  summary: string;
  messages: ContextMessage[];
  cap: number;
}): InsertDraft {
  const summary = (input.summary || "").trim();
  const messages = input.messages.map((m) => ({
    author: authorField(m.author),
    when: oneLine(m.when || ""),
    body: normalizeMessageText(m.body || ""),
  }));
  const full = render(input.room, input.timeLabel, summary, messages);
  if (!summary && messages.every((m) => !m.body)) {
    return { text: "", total: 0, used: 0, trimmed: false, empty: true, summary, messages, timeLabel: input.timeLabel };
  }
  if (full.length <= input.cap) {
    return { text: full, total: full.length, used: full.length, trimmed: false, empty: false, summary, messages, timeLabel: input.timeLabel };
  }
  let kept = messages.slice();
  let text = full;
  while (kept.length && text.length > input.cap) {
    kept = kept.slice(1);
    text = render(input.room, input.timeLabel, summary, kept);
  }
  if (text.length > input.cap) {
    text = renderClippedSummary(input.room, input.timeLabel, summary, input.cap);
    kept = [];
  }
  return {
    text,
    total: full.length,
    used: text.length,
    trimmed: true,
    empty: false,
    summary,
    messages: kept,
    timeLabel: input.timeLabel,
  };
}

function messageLines(messages: { author: string; when: string; body: string }[]): string[] {
  return messages
    .filter((m) => m.body)
    .map((m) => {
      const author = authorField(m.author);
      const when = oneLine(m.when);
      let label = when ? `${author} ${when}` : author;
      const body = indentBodyLines(m.body);
      if (headerForgesMarker(`[${label}]`)) label = `· ${label}`;
      return `[${label}] ${body}`;
    });
}

/** The only assembler. `summaryBody` is already indented by indentBodyLines. */
function assemble(room: string, timeLabel: string, summaryBody: string, lines: string[]): string {
  return `[Room context · ${oneLine(room)} · ${oneLine(timeLabel)}]\nSummary: ${summaryBody}\nNewest messages:\n${lines.join("\n")}\n[End room context]`;
}

function render(room: string, timeLabel: string, summary: string, messages: { author: string; when: string; body: string }[]): string {
  return assemble(room, timeLabel, indentBodyLines(summary), messageLines(messages));
}

/** Cap fallback. The summary is indented first, then clipped, so a cut cannot uncover a column-0 line. */
function renderClippedSummary(room: string, timeLabel: string, summary: string, cap: number): string {
  const shell = assemble(room, timeLabel, "", []);
  const budget = Math.max(0, cap - shell.length);
  return assemble(room, timeLabel, indentBodyLines(summary).slice(0, budget), []);
}

export function trimPostText(text: string, cap: number): { text: string; over: boolean } {
  if (text.length <= cap) return { text, over: false };
  return { text: text.slice(0, cap), over: true };
}
