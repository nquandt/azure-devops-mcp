// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { AsyncLocalStorage } from "async_hooks";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { logger } from "./logger.js";

interface RequestContext {
  /** The bearer token of the request (authentication type "header"). */
  token?: string;
  /** The organization of the request: from the path `/mcp/<organization>`, else the default organization. */
  organization: string;
}

/** The context of the HTTP request that is being handled. */
const requestContext = new AsyncLocalStorage<RequestContext>();

/** The organization of the HTTP request that is being handled, if one is being handled. */
export function requestOrganization(): string | undefined {
  return requestContext.getStore()?.organization;
}

/** An Azure DevOps organization name: letters, digits and hyphens, at most 50 characters. */
const ORGANIZATION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

/** `/mcp` or `/mcp/<organization>`, with an optional slash at the end. */
const MCP_PATH = /^\/mcp(?:\/([^/]+))?\/?$/;

/**
 * Authentication type "header": the token comes from the `Authorization: Bearer <token>` header of each HTTP request.
 * The caller (for example an MCP gateway) gets an Azure DevOps token for the person or the identity it acts for.
 */
export function headerAuthenticator(): () => Promise<string> {
  return async () => {
    const token = requestContext.getStore()?.token;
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

/** The organization of a request path, or an error status and message. */
export function organizationOfPath(path: string, defaultOrganization: string | undefined): { organization: string } | { status: number; error: string } {
  const match = MCP_PATH.exec(path);
  if (!match) return { status: 404, error: "not found" };
  let organization = defaultOrganization;
  if (match[1] !== undefined) {
    try {
      organization = decodeURIComponent(match[1]);
    } catch {
      return { status: 400, error: "Not a valid organization name." };
    }
  }
  if (!organization) return { status: 404, error: "No organization: use the path /mcp/<organization>." };
  if (!ORGANIZATION.test(organization)) return { status: 400, error: "Not a valid organization name." };
  return { organization };
}

export interface HttpOptions {
  host: string;
  port: number;
  /** When true, each request must have a bearer token, and the tools use it. */
  headerAuth: boolean;
  /** The organization of the path `/mcp`. Without it, only `/mcp/<organization>` is served. */
  defaultOrganization?: string;
  /** Makes a new server with all tools for one request (stateless mode). */
  createMcpServer: () => McpServer;
}

/**
 * Serves MCP over Streamable HTTP at `/mcp/<organization>`, and at `/mcp` for the default organization.
 * Stateless: each POST gets a new server and transport. `/healthz` answers 200. The server never logs the token.
 */
export async function serveHttp(options: HttpOptions): Promise<void> {
  const httpServer = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") return sendJson(response, 200, { ok: true });
    const target = organizationOfPath(path, options.defaultOrganization);
    if ("error" in target) return sendJson(response, target.status, { error: target.error });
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
    await requestContext.run({ token: options.headerAuth ? token : undefined, organization: target.organization }, handle);
  });
  await new Promise<void>((resolve) => httpServer.listen(options.port, options.host, resolve));
  logger.info("Azure DevOps MCP Server listens on HTTP", {
    host: options.host,
    port: options.port,
    path: "/mcp/<organization>",
    defaultOrganization: options.defaultOrganization,
    headerAuth: options.headerAuth,
  });
}
