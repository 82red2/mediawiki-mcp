#!/usr/bin/env node
// src/index.ts — Entry point: selects transport based on the CLI flag

import { createServer } from "node:http";

import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpExpressApp } from "@modelcontextprotocol/express";

import { getConfig } from "./config.js";
import { getLogger } from "./logger.js";
import { createMediaWikiServer } from "./server.js";

/**
 * Main entry point. Loads config, then dispatches to stdio or remote
 * transport based on the --remote CLI flag.
 */
async function main(): Promise<void> {
  // Load config (triggers dotenv + Zod validation)
  const config = getConfig();
  const log = getLogger();

  if (config.server.mode === "stdio") {
    await runStdio(log);
  } else {
    await runRemote(log, config.server.host, config.server.port);
  }
}

/**
 * Run the MCP server over stdio (for local process clients).
 *
 * CRITICAL: console.log is forbidden in stdio mode — stdout is the
 * MCP message channel. All logging goes to stderr via pino.
 */
async function runStdio(log: import("pino").Logger): Promise<void> {
  log.info("starting mediawiki-mcp in stdio mode");

  // serveStdio takes a factory, handles transport + connection lifecycle
  // ⚠️ console.log is FORBIDDEN in stdio mode — stdout is the MCP channel
  // All logging goes to stderr via pino (already configured)
  const handle = serveStdio(() => createMediaWikiServer());

  // Graceful shutdown
  process.on("SIGINT", () => {
    log.info("received SIGINT, shutting down");
    void handle.close();
  });
  process.on("SIGTERM", () => {
    log.info("received SIGTERM, shutting down");
    void handle.close();
  });
}

/**
 * Run the MCP server over Streamable HTTP (for remote clients).
 *
 * Uses createMcpHandler (per-request server factory) + createMcpExpressApp
 * (Express with JSON parsing and DNS rebinding protection pre-configured).
 * MCP traffic is served on /mcp; health check on /health.
 */
async function runRemote(
  log: import("pino").Logger,
  host: string,
  port: number,
): Promise<void> {
  log.info({ host, port }, "starting mediawiki-mcp in remote mode");

  // createMcpHandler takes a factory, returns a web-standard { fetch, close, notify, bus } handler
  // The factory is called once per HTTP request (per-request server instance)
  const handler = createMcpHandler(() => createMediaWikiServer());

  // toNodeHandler adapts the web-standard handler to Node's (req, res)
  const nodeHandler = toNodeHandler(handler);

  // createMcpExpressApp: express() with express.json() + DNS rebinding protection pre-configured
  const app = createMcpExpressApp();

  // MCP endpoint — all MCP traffic goes through /mcp
  app.all("/mcp", (req, res) => {
    void nodeHandler(req, res, req.body);
  });

  // Health check endpoint (useful for Docker/K8s liveness probes)
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "mediawiki-mcp" });
  });

  // Start listening
  const httpServer = createServer(app);

  httpServer.listen(port, host, () => {
    log.info(
      { url: `http://${host}:${port}/mcp` },
      "mediawiki-mcp listening — connect your MCP client to this URL",
    );
  });

  // Graceful shutdown
  const shutdown = (): void => {
    log.info("shutting down server");
    void handler.close();
    httpServer.close(() => {
      log.info("server closed");
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  // Use console.error here — logger may not be initialized yet
  // (e.g., if config validation fails before logger is created)
  console.error("Fatal error:", err);
  process.exit(1);
});
