import { normalizeMessageText } from "../domain/external-id";
import { authorField, indentBodyLines } from "../domain/format";

/** Local summarizer. The server never sees the raw turns, only whatever this returns. */
export interface Summarizer {
  summarize(turns: { author: string; body: string }[]): string;
}

export const DEFAULT_LINE_CHARS = 160;
export const DEFAULT_BUDGET_TOKENS = 400;

/** Same shape as the repo's offline extractive summarizer: one trimmed line per turn. */
export class TrimmedExtractiveSummarizer implements Summarizer {
  constructor(
    readonly lineChars = DEFAULT_LINE_CHARS,
    private readonly budgetTokens = DEFAULT_BUDGET_TOKENS,
  ) {}

  summarize(turns: { author: string; body: string }[]): string {
    const lines = turns.map((turn) => {
      const body = indentBodyLines(normalizeMessageText(turn.body).slice(0, this.lineChars));
      return `${authorField(turn.author)}: ${body}`;
    });
    while (lines.length > 1 && estimateTokens(lines.join("\n")) > this.budgetTokens) {
      lines.shift();
    }
    return lines.join("\n");
  }
}

export function estimateTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}
