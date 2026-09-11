// src/config.ts

import "dotenv/config";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";

/**
 * Centralized configuration validated by Zod and loaded from .env via dotenv.
 * Every module imports from here — no scattered process.env reads.
 */

const configSchema = z
  .object({
    MEDIAWIKI_URL: z
      .string()
      .url("MEDIAWIKI_URL must be a valid URL like https://wiki.example.com")
      .transform((url) => url.replace(/\/+$/, "")),

    MEDIAWIKI_API_PATH: z
      .string()
      .default("/w/api.php")
      .refine(
        (p) => p.startsWith("/"),
        "MEDIAWIKI_API_PATH must start with /",
      ),

    MEDIAWIKI_USERNAME: z
      .string()
      .min(1)
      .optional()
      .describe("MediaWiki bot username (required unless READ_ONLY=true)"),

    MEDIAWIKI_PASSWORD: z
      .string()
      .min(1)
      .optional()
      .describe("MediaWiki bot password (required unless READ_ONLY=true)"),

    HOST: z.string().default("0.0.0.0"),

    PORT: z.coerce.number().int().min(1).max(65535).default(3001),

    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace"])
      .default("info"),

    READ_ONLY: z
      .enum(["true", "false", "1", "0"])
      .default("false")
      .transform((v) => v === "true" || v === "1"),

    MEDIAWIKI_HTTP_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(300000)
      .default(30000)
      .describe(
        "Per-request HTTP timeout in milliseconds for MediaWiki API calls (default: 30000)",
      ),

    MEDIAWIKI_MAX_TRANSFER_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(500 * 1024 * 1024)
      .default(50 * 1024 * 1024)
      .describe(
        "Maximum transfer size in bytes for file uploads and downloads, from 1 KiB to 500 MiB (default: 52428800)",
      ),

    MEDIAWIKI_FILE_ROOTS: z
      .string()
      .optional()
      .transform((value) =>
        value === undefined || value.trim() === ""
          ? []
          : value
              .split(",")
              .map((p) => p.trim())
              .filter((p) => p.length > 0),
      )
      .describe(
        "Comma-separated absolute directory paths allowed as upload sources. Absent or empty disables path uploads.",
      ),

    MEDIAWIKI_UPLOAD_URL_HOSTS: z
      .string()
      .optional()
      .transform((value) =>
        value === undefined || value.trim() === ""
          ? []
          : value
              .split(",")
              .map((h) => h.trim().toLowerCase())
              .filter((h) => h.length > 0),
      )
      .describe(
        "Comma-separated exact HTTPS hostnames allowed as upload-from-URL sources. Absent or empty disables URL uploads.",
      ),
  })
  .superRefine((data, ctx) => {
    for (const root of data.MEDIAWIKI_FILE_ROOTS ?? []) {
      if (!path.isAbsolute(root)) {
        ctx.addIssue({
          code: "custom",
          message: `MEDIAWIKI_FILE_ROOTS entries must be absolute paths; found '${root}'`,
          path: ["MEDIAWIKI_FILE_ROOTS"],
        });
      }
    }
    for (const host of data.MEDIAWIKI_UPLOAD_URL_HOSTS ?? []) {
      const valid = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(
        host,
      );
      if (!valid || isIP(host) !== 0) {
        ctx.addIssue({
          code: "custom",
          message: `MEDIAWIKI_UPLOAD_URL_HOSTS entries must be plain hostnames; found '${host}'`,
          path: ["MEDIAWIKI_UPLOAD_URL_HOSTS"],
        });
      }
    }
  })
  .refine(
    (data) =>
      data.READ_ONLY ||
      (data.MEDIAWIKI_USERNAME !== undefined &&
        data.MEDIAWIKI_PASSWORD !== undefined),
    {
      message:
        "MEDIAWIKI_USERNAME and MEDIAWIKI_PASSWORD are required when READ_ONLY is false",
      path: ["MEDIAWIKI_USERNAME"],
    },
  );

/** Inferred type for the validated environment configuration. */
export type EnvConfig = z.infer<typeof configSchema>;

export interface MediaWikiConfig {
  /** Base URL of the MediaWiki instance, e.g. https://wiki.example.com */
  url: string;
  /** Full Action API endpoint URL (url + apiPath) */
  apiEndpoint: string;
  /** Bot username for authenticated write operations */
  username?: string | undefined;
  /** Bot password for authenticated write operations */
  password?: string | undefined;
  /** Per-request HTTP timeout in milliseconds for MediaWiki API calls */
  httpTimeoutMs: number;
  /** Maximum transfer size in bytes for file uploads and downloads */
  maxTransferBytes: number;
  /** Absolute directory paths allowed as upload sources (empty = disabled) */
  fileRoots: string[];
  /** Exact HTTPS hostnames allowed for upload-from-URL (empty = disabled) */
  uploadUrlHosts: string[];
}

export interface ServerConfig {
  /** Transport mode: "stdio" (local process) or "remote" (HTTP/SSE) */
  mode: "stdio" | "remote";
  /** Host to bind the HTTP server (remote mode only) */
  host: string;
  /** Port for the HTTP server (remote mode only) */
  port: number;
}

export interface AppConfig {
  mediawiki: MediaWikiConfig;
  server: ServerConfig;
  /** Raw validated env vars */
  env: EnvConfig;
  /** When true, all write/mutation tools are disabled at registration time. */
  readOnly: boolean;
}

/**
 * Parse and validate environment variables into an AppConfig.
 * dotenv has already loaded .env into process.env via `import "dotenv/config"`.
 */
function loadConfig(): AppConfig {
  const env = configSchema.parse(process.env);

  // CLI flag overrides env for transport mode
  const mode: "stdio" | "remote" = process.argv.includes("--remote")
    ? "remote"
    : "stdio";

  return {
    mediawiki: {
      url: env.MEDIAWIKI_URL,
      apiEndpoint: `${env.MEDIAWIKI_URL}${env.MEDIAWIKI_API_PATH}`,
      username: env.MEDIAWIKI_USERNAME,
      password: env.MEDIAWIKI_PASSWORD,
      httpTimeoutMs: env.MEDIAWIKI_HTTP_TIMEOUT_MS,
      maxTransferBytes: env.MEDIAWIKI_MAX_TRANSFER_BYTES,
      fileRoots: env.MEDIAWIKI_FILE_ROOTS,
      uploadUrlHosts: env.MEDIAWIKI_UPLOAD_URL_HOSTS,
    },
    server: {
      mode,
      host: env.HOST,
      port: env.PORT,
    },
    env,
    readOnly: env.READ_ONLY,
  };
}

let _config: AppConfig | undefined;

/**
 * Get the app configuration (parsed once, cached).
 * Throws on first call if env vars are missing or malformed.
 */
export function getConfig(): AppConfig {
  if (!_config) {
    _config = loadConfig();
  }
  return _config;
}
