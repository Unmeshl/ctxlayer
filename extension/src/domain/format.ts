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

/** Lines after the first sit two spaces in, so a body cannot forge a column-0 header or marker. */
export function indentBodyLines(text: string): string {
  const lines = text.split("\n");
  return lines.map((line, index) => (index === 0 ? line : `  ${line}`)).join("\n");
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
    author: m.author,
    when: m.when || "",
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
    const marker = "Summary: ";
    const head = `[Room context · ${input.room} · ${input.timeLabel}]\n${marker}`;
    const tail = `\nNewest messages:\n\n[End room context]`;
    const budget = Math.max(0, input.cap - head.length - tail.length);
    text = head + summary.slice(0, budget) + tail;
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

function render(room: string, timeLabel: string, summary: string, messages: { author: string; when: string; body: string }[]): string {
  const lines = messages
    .filter((m) => m.body)
    .map((m) => `[${m.author}${m.when ? ` ${m.when}` : ""}] ${indentBodyLines(m.body)}`);
  return `[Room context · ${room} · ${timeLabel}]\nSummary: ${indentBodyLines(summary)}\nNewest messages:\n${lines.join("\n")}\n[End room context]`;
}

export function trimPostText(text: string, cap: number): { text: string; over: boolean } {
  if (text.length <= cap) return { text, over: false };
  return { text: text.slice(0, cap), over: true };
}
