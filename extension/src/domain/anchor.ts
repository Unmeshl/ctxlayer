export interface Box {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PillBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** 8px above the composer box. One 8px nudge, then the corner fallback. */
export function placeComposerPill(
  box: Box | null,
  overlaps: (pill: PillBox) => boolean,
  pillWidth = 148,
): { mode: "anchor" | "fallback"; top: number; left: number; height: number } {
  const height = 28;
  if (!box) return fallback();
  let top = box.top - 8 - height;
  const left = box.left;
  const pill = () => ({ top, left, width: pillWidth, height });
  if (overlaps(pill())) top -= 8;
  if (top < 0 || overlaps(pill())) return fallback();
  return { mode: "anchor", top, left, height };
}

export function fallback(): { mode: "fallback"; top: number; left: number; height: number } {
  return { mode: "fallback", top: 0, left: 0, height: 40 };
}

/** Visual position. Anchor mode is fixed at the computed box, 8px above, not below it. */
export function pillStyle(place: { mode: "anchor" | "fallback"; top: number; left: number }): Record<string, string> {
  if (place.mode === "fallback") {
    return { position: "fixed", right: "40px", bottom: "128px", top: "auto", left: "auto" };
  }
  return { position: "fixed", top: `${place.top}px`, left: `${place.left}px`, right: "auto", bottom: "auto" };
}

/** Insert prefers above the pill; post prefers below. Flip when that side has under 320px. */
export function popoverPlacement(input: {
  prefer: "above" | "below";
  top: number;
  bottom: number;
  viewportHeight: number;
}): "above" | "below" {
  const above = input.top;
  const below = input.viewportHeight - input.bottom;
  if (input.prefer === "above") return above < 320 ? "below" : "above";
  return below < 320 ? "above" : "below";
}

export function themeFromBackground(color: string): "dark" | "light" {
  const match = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
  if (!match) return "dark";
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return l > 0.6 ? "light" : "dark";
}
