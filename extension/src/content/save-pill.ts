import { SAVE_COPY, type SaveIndicator } from "../domain/save-turn";

export function paintSavePill(save: HTMLButtonElement, view: SaveIndicator): void {
  save.hidden = view.state === "hidden";
  save.textContent = view.label;
  save.classList.remove("done", "warn", "danger", "busy");
  if (view.state === "saved") save.classList.add("done");
  if (view.state === "waiting") save.classList.add("warn");
  if (view.state === "failed") save.classList.add("danger");
  if (view.state === "paused" || view.state === "saving") save.classList.add("busy");
  save.setAttribute("aria-label", view.label ? `${view.label} · save every turn` : "save every turn");
  save.setAttribute("aria-live", "off");
}

/** The popover a save-pill press opens. The body is the pressed line. */
export function fillSavePopover(
  body: HTMLElement,
  footer: HTMLElement,
  view: SaveIndicator,
  actions: Partial<Record<SaveIndicator["buttons"][number], () => void>>,
): void {
  body.replaceChildren();
  if (view.title) {
    body.setAttribute("role", view.state === "waiting" ? "status" : "alert");
    const title = document.createElement("b");
    title.textContent = view.title;
    body.append(title, document.createTextNode(`. ${view.body}`));
  } else {
    body.removeAttribute("role");
    body.textContent = view.body;
  }
  footer.replaceChildren();
  const labels = {
    pause: SAVE_COPY.pause,
    resume: SAVE_COPY.resume,
    cancel: SAVE_COPY.cancelWaiting,
    try: SAVE_COPY.tryAgain,
    close: SAVE_COPY.close,
  } as const;
  for (const name of view.buttons) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = labels[name];
    button.addEventListener("click", () => actions[name]?.());
    footer.append(button);
  }
}
