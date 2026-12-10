/**
 * Operation names and JSON fields match this repo's CLI and the hosted MCP tools
 * (has-new, context, ingest, commit). The repo has no HTTP router. The MCP
 * connection authenticates as the agent named by the bearer token. The extension
 * calls those operations as JSON under `/v1` with `Authorization: Bearer`.
 *
 * `GET /v1/rooms` is not in the CLI or the MCP schema. The options page needs a
 * room list; the path is unverified and the error state covers a miss.
 * Commit is implemented and not called: inserting room context must not move the cursor.
 */
export const ROUTES = {
  hasNew: "/v1/has-new",
  context: "/v1/context",
  ingest: "/v1/ingest",
  commit: "/v1/commit",
  rooms: "/v1/rooms",
} as const;

export const RAW_MESSAGES_PATH = "/v1/messages";

/** Unverified. This repo has no OAuth router. */
export const OAUTH = {
  authorizePath: "/oauth/authorize",
  tokenPath: "/oauth/token",
  clientId: "ctxlayer-extension",
} as const;
