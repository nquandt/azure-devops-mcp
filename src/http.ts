// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { logger } from "./logger.js";

/** The bearer token of the HTTP request that is being handled (authentication type "header"). */
const requestToken = new AsyncLocalStorage<string>();

/**
 * Authentication type "header": the token comes from the `Authorization: Bearer <token>` header of each HTTP request.
 * The caller (for example an MCP gateway) gets an Azure DevOps token for the person or the identity it acts for.
 */
export function headerAuthenticator(): () => Promise<string> {
  return async () => {
    const token = requestToken.getStore();
    if (!token) throw new Error("No bearer token in the request.");
    return token;
  };
}

function bearerToken(request: IncomingMessage): string | undefined {
  const value = request.headers.authorization;
  if (!value) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(value);
  return match?.[1];
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

export interface HttpOptions {
  host: string;
  port: number;
  /** When true, each request must have a bearer token, and the tools use it. */
  headerAuth: boolean;
  /** Makes a new server with all tools for one request (stateless mode). */
  createMcpServer: () => McpServer;
}

/**
 * Serves MCP over Streamable HTTP at `/mcp`, stateless: each POST gets a new server and transport.
 * `/healthz` answers 200. The server never logs the token.
 */
export async function serveHttp(options: HttpOptions): Promise<void> {
  const httpServer = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") return sendJson(response, 200, { ok: true });
    if (path !== "/mcp") return sendJson(response, 404, { error: "not found" });
    if (request.method !== "POST") {
      return sendJson(response, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { allow: "POST" });
    }
    const token = bearerToken(request);
    if (options.headerAuth && !token) {
      return sendJson(response, 401, { jsonrpc: "2.0", error: { code: -32001, message: "A bearer token is required." }, id: null }, { "www-authenticate": "Bearer" });
    }
    const handle = async () => {
      const server = options.createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on("close", () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(request, response);
      } catch (error) {
        logger.error("Error in an HTTP request", { error: error instanceof Error ? error.message : String(error) });
        if (!response.headersSent) sendJson(response, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error." }, id: null });
      }
    };
    if (options.headerAuth && token) await requestToken.run(token, handle);
    else await handle();
  });
  await new Promise<void>((resolve) => httpServer.listen(options.port, options.host, resolve));
  logger.info("Azure DevOps MCP Server listens on HTTP", { host: options.host, port: options.port, path: "/mcp", headerAuth: options.headerAuth });
}
