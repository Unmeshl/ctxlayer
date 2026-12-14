import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface Hit {
  url: string;
  method: string;
  body: string;
  authorization: string;
}

const TAIL = "RAW_TAIL_DO_NOT_UPLOAD_9f3c";
let hasNewGate: Promise<void> | null = null;

/** Hold the next has-new so a test can look at the page while Save and test is in flight. */
export function holdNextHasNew(): { release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  hasNewGate = gate;
  return {
    release: () => {
      if (hasNewGate === gate) hasNewGate = null;
      release();
    },
  };
}
const assistant = `${"A".repeat(180)}${TAIL}`;

export function assistantText(): string {
  return assistant;
}

export function rawTail(): string {
  return TAIL;
}

export async function startMock(apiPort = 0): Promise<{
  api: string;
  raw: string;
  chatUrl: string;
  longUrl: string;
  apiHits: Hit[];
  rawHits: Hit[];
  close: () => Promise<void>;
}> {
  const apiHits: Hit[] = [];
  const rawHits: Hit[] = [];
  const apiServer = createServer((req, res) => void onApi(req, res, apiHits));
  const rawServer = createServer((req, res) => void onRaw(req, res, rawHits));
  const boundApi = await listen(apiServer, apiPort);
  const rawPort = await listen(rawServer);
  return {
    api: `http://127.0.0.1:${boundApi}`,
    raw: `http://127.0.0.1:${rawPort}`,
    chatUrl: `http://127.0.0.1:${boundApi}/chat`,
    longUrl: `http://127.0.0.1:${boundApi}/long`,
    apiHits,
    rawHits,
    close: () => Promise.all([close(apiServer), close(rawServer)]).then(() => undefined),
  };
}

function onApi(req: IncomingMessage, res: ServerResponse, hits: Hit[]): void {
  const url = req.url ?? "/";
  if (req.method === "GET" && url.startsWith("/blank")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><html><body><p>No composer here.</p></body></html>");
    return;
  }
  if (req.method === "GET" && url.startsWith("/long")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(longChatPage());
    return;
  }
  if (req.method === "GET" && url.startsWith("/chat")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(chatPage());
    return;
  }
  readBody(req).then(async (body) => {
    hits.push({ url, method: req.method ?? "GET", body, authorization: req.headers.authorization ?? "" });
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/v1/rooms")) {
      send(res, { rooms: ["room-1"] });
      return;
    }
    if (url.startsWith("/v1/search")) {
      send(res, { hits: [], agent: "ada" });
      return;
    }
    if (url.startsWith("/v1/has-new")) {
      const gate = hasNewGate;
      hasNewGate = null;
      if (gate) await gate;
      send(res, { count: 1, agent: "ada" });
      return;
    }
    if (url.startsWith("/v1/context")) {
      send(res, {
        last_id: 2,
        version: 1,
        needs_summary: false,
        summary: "Launch checklist is 6 of 9 done.",
        messages: [{ id: 2, author: "ada", body: "Pricing page is on staging.", when: "12:01", is_new: true }],
      });
      return;
    }
    if (url.startsWith("/v1/ingest")) {
      send(res, { id: 9, duplicate: false });
      return;
    }
    if (url.startsWith("/v1/commit")) {
      send(res, { version: 1 });
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

function onRaw(req: IncomingMessage, res: ServerResponse, hits: Hit[]): void {
  readBody(req).then((body) => {
    hits.push({ url: req.url ?? "/", method: req.method ?? "GET", body, authorization: req.headers.authorization ?? "" });
    send(res, { ok: true });
  });
}

function longChatPage(): string {
  const users = Array.from({ length: 30 }, (_, i) => `<div data-testid="user-message">Turn ${i} asks a short question.</div>`).join("");
  return `<!doctype html><html><body>${users}
    <div data-testid="assistant-message"><div class="markdown">A short answer.</div></div>
    <fieldset class="composer"><div class="ProseMirror" contenteditable="true" role="textbox"></div></fieldset>
  </body></html>`;
}

function chatPage(): string {
  return `<!doctype html><html><body>
    <div data-testid="user-message">What should we do next?</div>
    <div data-testid="assistant-message">
      <div class="markdown">${assistant}</div>
      <div data-testid="message-actions"></div>
    </div>
    <fieldset class="composer"><div class="ProseMirror" contenteditable="true" role="textbox"></div></fieldset>
  </body></html>`;
}

function send(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function listen(server: ReturnType<typeof createServer>, port = 0): Promise<number> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
