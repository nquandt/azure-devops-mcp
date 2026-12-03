# Azure DevOps MCP Server with the HTTP transport, for a sidecar next to an MCP gateway.
#   docker build -t azure-devops-mcp .
# The gateway sends an Azure DevOps token (resource 499b84ac-1321-427f-aa17-267ca6975798) on each request.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
# Each request names its organization in the path /mcp/<organization>. ADO_ORG (optional): the organization of /mcp.
# MCP_HOST: 127.0.0.1 keeps it reachable from the same pod only.
ENV ADO_ORG="" MCP_HOST=127.0.0.1 MCP_PORT=8090
EXPOSE 8090
CMD ["sh", "-c", "exec node dist/index.js \"$ADO_ORG\" -a header --transport http --host \"$MCP_HOST\" --port \"$MCP_PORT\""]
