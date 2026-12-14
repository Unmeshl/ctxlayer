import { reviewPreview, waitingPopupLine, POST_COPY } from "../domain/post-copy";
import { formatClock } from "../domain/format";
import { OTHER_ROOM, OTHER_ROOM_VALUE } from "../domain/rooms";
import { checkIcon, markIcon } from "./icons";

export type PopupKind =
  | "default"
  | "loading"
  | "empty"
  | "signedout"
  | "unreachable"
  | "siteoff"
  | "unsupported"
  | "dom"
  | "success";

export interface PopupModel {
  kind: PopupKind;
  room: string;
  rooms: string[];
  agent: string;
  host: string;
  updatedLabel: string;
  lastConnectedLabel: string;
  waitingCount?: number;
  waitingPosts?: { key: string; preview: string; site: string; at: number }[];
  saveEveryTurn?: boolean;
  savePaused?: boolean;
}

const COPY = {
  signedOutTitle: "You’re signed out",
  signedOutBody: "Sign in to read and post in your room. Nothing is sent until you do.",
  unreachableTitle: "Can’t reach ctxlayer",
  promptTitle: "Can’t find the prompt box",
  promptBody: "This page may have changed. Copy the room context and paste it yourself.",
  unsupportedTitle: "This site isn’t supported",
  unsupportedBody: "ctxlayer works on claude.ai, chatgpt.com and grok.com.",
  choose: "Choose a room",
  nothing: "Nothing is posted unless you choose.",
  insertedTitle: "Inserted in the prompt box",
  insertedBody: "Review it, then send. Nothing was sent for you.",
};

export function renderPopup(model: PopupModel, doc: Document = document): HTMLElement {
  const root = el(doc, "div", { class: "popup", role: "group", "aria-label": "ctxlayer popup" });
  const header = el(doc, "header");
  header.append(markIcon(), el(doc, "span", { class: "name" }, "ctxlayer"), status(doc, model));
  const body = el(doc, "div", { class: "body" });
  body.append(...bodyNodes(doc, model));
  const primary = el(doc, "button", { class: "btn primary block", id: "primary", type: "button" }, primaryLabel(model)) as HTMLButtonElement;
  if (model.kind === "loading" || model.kind === "success") primary.disabled = true;
  if (model.kind === "loading") primary.prepend(el(doc, "span", { class: "spin" }));
  body.append(primary);
  if (model.kind !== "signedout" && model.kind !== "unreachable" && model.kind !== "loading") {
    const line = model.saveEveryTurn && !model.savePaused && model.kind !== "dom"
      ? `Every finished turn is saved to ${model.room}.`
      : COPY.nothing;
    body.append(el(doc, "div", { class: "muted sm", style: "text-align:center" }, line));
  }
  const footer = el(doc, "footer");
  const settingsBtn = el(doc, "button", { class: "link sm", id: "settings", type: "button" }, "Settings");
  if (model.kind === "signedout" || model.kind === "unreachable") settingsBtn.dataset.target = "connection";
  footer.append(settingsBtn);
  footer.append(el(doc, "span", { id: "updated" }, model.updatedLabel ? `Updated ${model.updatedLabel}` : ""));
  root.append(header, body, footer);
  return root;
}

function status(doc: Document, model: PopupModel): HTMLElement {
  const word: Record<PopupKind, string> = {
    default: "Connected",
    loading: "Checking…",
    empty: "No room set",
    signedout: "Signed out",
    unreachable: "Can’t reach ctxlayer",
    siteoff: "Connected",
    unsupported: "Connected",
    dom: "Connected",
    success: "Connected",
  };
  const dotClass: Record<PopupKind, string> = {
    default: "",
    loading: "warn",
    empty: "warn",
    signedout: "err",
    unreachable: "err",
    siteoff: "off",
    unsupported: "",
    dom: "warn",
    success: "",
  };
  const row = el(doc, "span", { class: "st" });
  row.append(el(doc, "span", { class: `dot ${dotClass[model.kind]}`.trim() }), doc.createTextNode(word[model.kind]));
  return row;
}

function bodyNodes(doc: Document, model: PopupModel): Node[] {
  if (model.kind === "loading") {
    return [
      labeled(doc, "Room", el(doc, "div", { class: "skel", style: "width:60%;height:40px;border-radius:12px" })),
      labeled(doc, "Posting as", el(doc, "div", { class: "skel", style: "width:35%" })),
      el(doc, "div", { class: "skel", style: "width:80%;height:40px;border-radius:12px" }),
    ];
  }
  if (model.kind === "signedout") {
    return [banner(doc, "err", "alert", COPY.signedOutTitle, COPY.signedOutBody)];
  }
  const nodes: Node[] = [];
  if ((model.waitingCount ?? 0) > 0) nodes.push(waitingRow(doc, model));
  if (model.kind === "unreachable") {
    const last = model.lastConnectedLabel ? ` Last connected ${model.lastConnectedLabel}.` : "";
    nodes.push(banner(doc, "err", "alert", COPY.unreachableTitle, `Your chat and prompt are untouched.${last}`));
  }
  if (model.kind === "unsupported") {
    nodes.push(banner(doc, "", "", COPY.unsupportedTitle, COPY.unsupportedBody));
  }
  nodes.push(roomRow(doc, model));
  nodes.push(postingAs(doc, model));
  if (model.kind !== "unsupported") nodes.push(siteSwitch(doc, model));
  if (model.saveEveryTurn && model.kind !== "unreachable" && model.kind !== "unsupported" && model.kind !== "siteoff") {
    nodes.push(saveStatus(doc, model));
  }
  if (model.kind === "dom") nodes.push(banner(doc, "warn", "alert", COPY.promptTitle, COPY.promptBody));
  if (model.kind === "success") nodes.push(banner(doc, "ok", "status", COPY.insertedTitle, COPY.insertedBody));
  return nodes;
}

function saveStatus(doc: Document, model: PopupModel): HTMLElement {
  const row = el(doc, "div", { class: "saverow", id: "save-row" });
  if (model.kind === "dom") {
    row.append(el(doc, "span", { class: "l" }, "‖ Not saving: this page may have changed"));
    return row;
  }
  if (model.savePaused) {
    row.append(el(doc, "span", { class: "l" }, "‖ Paused in this chat"), el(doc, "button", { class: "link sm", id: "save-pause", type: "button" }, "Resume"));
    return row;
  }
  row.append(
    el(doc, "span", { class: "l" }, `↑ Saving every turn to ${model.room}`),
    el(doc, "button", { class: "link sm", id: "save-pause", type: "button" }, "Pause in this chat"),
  );
  return row;
}

function waitingRow(doc: Document, model: PopupModel): HTMLElement {
  const wrap = el(doc, "div");
  const row = el(doc, "div", { class: "waiting-row", id: "waiting-row" });
  row.append(el(doc, "span", { class: "dot warn" }), doc.createTextNode(` ${waitingPopupLine(model.waitingCount ?? 0)} `));
  row.append(el(doc, "button", { class: "link sm", id: "review-posts", type: "button" }, POST_COPY.review));
  wrap.append(row);
  const list = el(doc, "ul", { class: "waiting-list", id: "waiting-list", hidden: "hidden" });
  for (const post of model.waitingPosts ?? []) {
    const item = el(doc, "li");
    item.append(
      el(doc, "span", {}, `${reviewPreview(post.preview)} · ${post.site} · ${formatClock(new Date(post.at))}`),
      el(doc, "button", { class: "link sm", type: "button", "data-cancel-post": post.key }, POST_COPY.cancel),
    );
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

function roomRow(doc: Document, model: PopupModel): HTMLElement {
  const select = el(doc, "select", { class: "sel", id: "room", "aria-label": "Room" }) as HTMLSelectElement;
  const empty = el(doc, "option", { value: "" }, COPY.choose) as HTMLOptionElement;
  select.append(empty);
  for (const room of model.rooms) {
    if (room === OTHER_ROOM_VALUE) continue;
    select.append(el(doc, "option", { value: room }, room));
  }
  select.append(el(doc, "option", { value: OTHER_ROOM_VALUE }, OTHER_ROOM));
  select.value = model.room && model.rooms.includes(model.room) ? model.room : "";
  if (!model.room) empty.selected = true;
  return labeled(doc, "Room", select);
}

function postingAs(doc: Document, model: PopupModel): HTMLElement {
  const span = el(doc, "span");
  if (!model.agent || model.kind === "empty") span.append(el(doc, "span", { class: "muted" }, "—"));
  else {
    span.append(doc.createTextNode(model.agent), el(doc, "span", { class: "muted" }, " · ctxlayer extension"));
  }
  return labeled(doc, "Posting as", span);
}

function siteSwitch(doc: Document, model: PopupModel): HTMLElement {
  const on = model.kind !== "siteoff" && model.kind !== "unsupported";
  const row = el(doc, "div", { class: "inline" });
  const label = el(doc, "span");
  label.append(el(doc, "b", {}, "On for this site"), doc.createElement("br"), el(doc, "span", { class: "muted sm" }, model.host || ""));
  if (model.kind === "siteoff") label.append(el(doc, "span", { class: "muted sm" }, " Chrome will ask you to allow ctxlayer on this site."));
  const sw = el(doc, "button", {
    class: "sw",
    type: "button",
    role: "switch",
    "aria-checked": on ? "true" : "false",
    "aria-label": `ctxlayer on ${model.host}`,
    id: "site-switch",
  });
  row.append(label, sw);
  return row;
}

function primaryLabel(model: PopupModel): string {
  switch (model.kind) {
    case "loading":
      return "Checking connection…";
    case "empty":
      return "Choose a room";
    case "signedout":
      return "Sign in";
    case "unreachable":
      return "Try again";
    case "siteoff":
      return "Turn on for this site";
    case "unsupported":
      return "Open settings";
    case "dom":
      return "Copy room context";
    case "success":
      return "Inserted ✓";
    default:
      return "Insert room context";
  }
}

function banner(doc: Document, tone: string, role: string, title: string, body: string): HTMLElement {
  const node = el(doc, "div", { class: `banner ${tone}`.trim() });
  if (role) node.setAttribute("role", role);
  node.append(el(doc, "b", {}, title), doc.createTextNode(body));
  return node;
}

function labeled(doc: Document, k: string, child: Node): HTMLElement {
  const row = el(doc, "div", { class: "row" });
  row.append(el(doc, "span", { class: "k" }, k), child);
  return row;
}

function el(doc: Document, tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}

export { COPY, checkIcon };
