// src/logger.ts

import pino, { type Logger } from "pino";
import { getConfig } from "./config.js";

/**
 * Pino logger configured for MCP server safety.
 *
 * CRITICAL: Pino writes to stderr by default. This is essential for
 * stdio mode — stdout is the MCP message channel and must never be
 * used for logging. In remote mode, stderr is also safe (it goes to
 * server logs, not the HTTP response body).
 */

let _logger: Logger | undefined;

/**
 * Get the application logger (created once, cached).
 *
 * In development (NODE_ENV != "production"): uses pino-pretty for
 * human-readable colored output. In production: raw JSON to stderr.
 */
export function getLogger(): Logger {
  if (!_logger) {
    const config = getConfig();

    const baseOptions = {
      level: config.env.LOG_LEVEL,
      base: {
        service: "mediawiki-mcp",
      },
      redact: {
        paths: [
          "MEDIAWIKI_PASSWORD",
          "password",
          "token",
          "Authorization",
          "headers.Authorization",
          "*.MEDIAWIKI_PASSWORD",
          "*.password",
          "*.token",
          "*.Authorization",
          "[*].Authorization",
        ],
        censor: "[REDACTED]",
      },
    };

    // CRITICAL: stdout is the MCP JSON-RPC channel in stdio mode.
    // All log output MUST go to stderr, never stdout.
    //
    // Production (no transport): pino's second arg pins the destination
    // stream directly — straightforward.
    //
    // Development (pino-pretty transport): the parent destination argument
    // is ignored by the transport worker, which writes to stdout by
    // default. The transport's own `destination` option accepts a fd
    // number; 2 = stderr, 1 = stdout. Pinning it to 2 forces the worker
    // to write to stderr regardless of inherited stdio redirections.
    const isProd = process.env.NODE_ENV === "production";
    _logger = pino(
      {
        ...baseOptions,
        ...(isProd
          ? {}
          : {
              transport: {
                target: "pino-pretty",
                options: {
                  colorize: true,
                  translateTime: "SYS:HH:MM:ss.l",
                  ignore: "pid,hostname,service",
                  destination: 2, // 2 = stderr fd; never use 1 here
                },
              },
            }),
      },
      process.stderr,
    );
  }
  return _logger;
}

/**
 * Create a child logger with additional context (e.g. session ID, tool name).
 *
 * @example
 * const log = createChildLogger({ sessionId: "abc-123", tool: "search-pages" });
 * log.info("executing search");
 */
export function createChildLogger(bindings: Record<string, unknown>): Logger {
  return getLogger().child(bindings);
}
