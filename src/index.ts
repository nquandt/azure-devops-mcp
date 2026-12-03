#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getBearerHandler, getPersonalAccessTokenHandler, WebApi } from "azure-devops-node-api";
import yargs from "yargs";

import { createAuthenticator, installPatFetchInterceptor } from "./auth.js";
import { logger } from "./logger.js";
import { getOrgTenant } from "./org-tenants.js";
//import { configurePrompts } from "./prompts.js";
import { configureAllTools } from "./tools.js";
import { UserAgentComposer } from "./useragent.js";
import { getCliArgs } from "./utils.js";
import { packageVersion } from "./version.js";
import { DomainsManager } from "./shared/domains.js";
import { headerAuthenticator, requestOrganization, serveHttp } from "./http.js";

function isGitHubCodespaceEnv(): boolean {
  return process.env.CODESPACES === "true" && !!process.env.CODESPACE_NAME;
}

const defaultAuthenticationType = isGitHubCodespaceEnv() ? "azcli" : "interactive";

// Parse command line arguments using yargs
const argv = yargs(getCliArgs())
  .scriptName("mcp-server-azuredevops")
  .usage("Usage: $0 [organization] [options]")
  .version(packageVersion)
  .command("$0 [organization] [options]", "Azure DevOps MCP Server", (yargs) => {
    yargs.positional("organization", {
      describe: "Azure DevOps organization name. Optional only with '--transport http': there a request names its organization in the path /mcp/<organization>.",
      type: "string",
    });
  })
  .option("domains", {
    alias: "d",
    describe: "Domain(s) to enable: 'all' for everything, or specific domains like 'repositories builds work'. Defaults to 'all'.",
    type: "string",
    array: true,
    default: "all",
  })
  .option("authentication", {
    alias: "a",
    describe: "Type of authentication to use",
    type: "string",
    choices: ["interactive", "azcli", "env", "envvar", "pat", "header"],
    default: defaultAuthenticationType,
  })
  .option("transport", {
    describe: "Transport: 'stdio', or 'http' (Streamable HTTP at /mcp, stateless). The authentication type 'header' needs 'http'.",
    type: "string",
    choices: ["stdio", "http"],
    default: "stdio",
  })
  .option("host", {
    describe: "HTTP transport: the address to listen on",
    type: "string",
    default: "127.0.0.1",
  })
  .option("port", {
    describe: "HTTP transport: the port to listen on",
    type: "number",
    default: Number(process.env.PORT ?? 8080),
  })
  .option("tenant", {
    alias: "t",
    describe: "Azure tenant ID (optional, applied when using 'interactive' and 'azcli' type of authentication)",
    type: "string",
  })
  .help()
  .parseSync();

/** The organization of the server, or undefined when each HTTP request names its own. */
const defaultOrgName = (argv.organization as string | undefined) || undefined;

/** The organization of the request that is being handled: from its HTTP path, else the organization of the server. */
export function orgName(): string {
  const name = requestOrganization() ?? defaultOrgName;
  if (!name) throw new Error("No Azure DevOps organization: use the path /mcp/<organization>.");
  return name;
}

const domainsManager = new DomainsManager(argv.domains);
export const enabledDomains = domainsManager.getEnabledDomains();

function getAzureDevOpsClient(getAzureDevOpsToken: () => Promise<string>, userAgentComposer: UserAgentComposer, authType: string): () => Promise<WebApi> {
  return async () => {
    const accessToken = await getAzureDevOpsToken();
    // For pat, accessToken is base64("{email}:{token}"). Decode to extract the token part,
    // since getPersonalAccessTokenHandler prepends ":" internally and just needs the raw token.
    const authHandler = authType === "pat" ? getPersonalAccessTokenHandler(Buffer.from(accessToken, "base64").toString("utf8").split(":").slice(1).join(":")) : getBearerHandler(accessToken);
    const connection = new WebApi("https://dev.azure.com/" + orgName(), authHandler, undefined, {
      productName: "AzureDevOps.MCP",
      productVersion: packageVersion,
      userAgent: userAgentComposer.userAgent,
    });
    return connection;
  };
}

async function main() {
  logger.info("Starting Azure DevOps MCP Server", {
    organization: defaultOrgName,
    authentication: argv.authentication,
    tenant: argv.tenant,
    domains: argv.domains,
    enabledDomains: Array.from(enabledDomains),
    version: packageVersion,
    isCodespace: isGitHubCodespaceEnv(),
  });

  const headerAuth = argv.authentication === "header";
  if (headerAuth && argv.transport !== "http") throw new Error("The authentication type 'header' needs '--transport http'.");
  if (!defaultOrgName && !(headerAuth && argv.transport === "http")) throw new Error("The organization is required, except with '-a header --transport http'.");

  const userAgentComposer = new UserAgentComposer(packageVersion);
  const newServer = () => {
    const server = new McpServer({
      name: "Azure DevOps MCP Server",
      version: packageVersion,
      icons: [
        {
          src: "https://cdn.vsassets.io/content/icons/favicon.ico",
        },
      ],
    });
    server.server.oninitialized = () => {
      userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
    };
    return server;
  };
  const authenticator = headerAuth ? headerAuthenticator() : createAuthenticator(argv.authentication, argv.tenant ?? (await getOrgTenant(orgName())));

  if (argv.authentication === "pat") {
    const basicValue = await authenticator();
    installPatFetchInterceptor(basicValue);
    logger.debug("PAT mode: global fetch interceptor installed to rewrite Bearer -> Basic auth headers");
  }

  // removing prompts until further notice
  // configurePrompts(server);

  const connectionProvider = getAzureDevOpsClient(authenticator, userAgentComposer, argv.authentication);
  const withTools = (server: McpServer) => {
    configureAllTools(server, authenticator, connectionProvider, () => userAgentComposer.userAgent, enabledDomains);
    return server;
  };

  if (argv.transport === "http") {
    await serveHttp({ host: argv.host, port: argv.port, headerAuth, defaultOrganization: defaultOrgName, createMcpServer: () => withTools(newServer()) });
    return;
  }

  const server = withTools(newServer());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  logger.error("Fatal error in main():", error);
  process.exit(1);
});
