// src/server.ts

import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod";

import packageJson from "../package.json" with { type: "json" };

import { getConfig } from "./config.js";
import { getLogger } from "./logger.js";
import { MediaWikiApiError } from "./mediawiki.js";
import {
  deletePage,
  editPage,
  movePage,
  previewEditPage,
  readPage,
  searchPages,
} from "./mediawiki.js";
import type { ToolErrorPayload } from "./types.js";

/** Map a MediaWiki API error code onto the fixed vocabulary. */
export function mapCode(code: string): string {
  switch (code) {
    case "timeout":
    case "ratelimited":
    case "badtoken":
    case "invalid_json":
    case "no_credentials":
    case "login_failed":
    case "no_csrf_token":
    case "request_failed":
    case "http_error":
    case "server_error":
      return code;
    case "page_not_found":
    case "missingtitle":
    case "nosuchpageid":
    case "invalidtitle":
      return "not-found";
    case "protectedpage":
    case "permissiondenied":
    case "readapidenied":
    case "writeapidenied":
      return "permission-denied";
    case "source-not-allowed":
    case "file-too-large":
    case "invalid_input":
      return code;
    case "invalid-input":
      return "invalid-input";
    default:
      return "api-error";
  }
}

/**
 * Funnel every tool failure into the uniform structured error payload.
 * No raw exceptions escape the tool boundary.
 */
export function toToolError(err: unknown, action: string): CallToolResult {
  let payload: ToolErrorPayload;

  if (err instanceof MediaWikiApiError) {
    const details = Object.keys(err.extra).length > 0 ? err.extra : undefined;
    payload = {
      error: {
        code: mapCode(err.code),
        action,
        message: err.message,
        ...(details !== undefined ? { details } : {}),
      },
    };
  } else if (err instanceof Error) {
    payload = {
      error: {
        code: "internal",
        action,
        message: err.message,
      },
    };
  } else {
    payload = {
      error: {
        code: "internal",
        action,
        message: "Unknown error",
      },
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

/**
 * Factory that builds a fresh McpServer with all MediaWiki tools registered.
 *
 * Called once per:
 *   - stdio connection (by serveStdio)
 *   - HTTP request (by createMcpHandler)
 *
 * The same factory backs both transports — define tools once, serve everywhere.
 */
export function createMediaWikiServer(): McpServer {
  const config = getConfig();
  const log = getLogger().child({ component: "McpServer" });
  const writeToolsDisabled = config.readOnly;

  const instructions = writeToolsDisabled
    ? "MCP server for MediaWiki (READ-ONLY MODE). Write tools such as " +
      "edit-page, delete-page, and move-page are disabled. Use search-pages " +
      "to find content and read-page to fetch a full page."
    : "MCP server for MediaWiki. Use search-pages to find content, " +
      "read-page to fetch a page, and edit-page to create or modify pages.";

  const server = new McpServer(
    { name: "mediawiki-mcp", version: packageJson.version },
    {
      capabilities: { tools: {} },
      instructions,
    },
  );

  registerReadTools(server);

  if (!writeToolsDisabled) {
    registerWriteTools(server);
    log.info("write tools registered");
  } else {
    log.warn("running in read-only mode: write tools are disabled");
  }

  return server;
}

/** Register all read-only tools (safe in both normal and read-only mode). */
function registerReadTools(server: McpServer): void {
  registerSearchPages(server);
  registerReadPage(server);
}

/** Register write/mutation tools (skipped when READ_ONLY is enabled). */
function registerWriteTools(server: McpServer): void {
  registerEditPage(server);
  registerDeletePage(server);
  registerMovePage(server);
}

/** Register the search-pages tool (full-text search). */
function registerSearchPages(server: McpServer): void {
  server.registerTool(
    "search-pages",
    {
      description:
        "Search for pages in the wiki using MediaWiki full-text search. " +
        "Returns matching pages with title, page ID, snippet, size, and word count.",
      inputSchema: z.object({
        query: z.string().min(1).describe("The search query string"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of results (default: 10)"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await searchPages(query, limit ?? 10);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "search-pages");
      }
    },
  );
}

/** Register the read-page tool (fetch a single page by title). */
function registerReadPage(server: McpServer): void {
  server.registerTool(
    "read-page",
    {
      description:
        "Read a single wiki page by title. Returns the page title, page ID, " +
        "rendered HTML content, and the raw wikitext when available.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The page title"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ title }) => {
      try {
        const page = await readPage(title);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(page, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "read-page");
      }
    },
  );
}

/** Register the edit-page tool (create or modify a page). */
/** Input schema for edit-page. Exported for tests. */
export const editPageSchema = z.object({
  title: z.string().min(1).describe("The page title"),
  content: z.string().min(1).describe("The new page content (wikitext)"),
  summary: z
    .string()
    .min(1)
    .describe("Edit summary shown in the page history (required)"),
  minor: z
    .boolean()
    .optional()
    .describe("Mark as a minor edit (default: false)"),
  bot: z
    .boolean()
    .optional()
    .describe("Mark as a bot edit (default: true)"),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "Set to true to actually edit. Omit/false = dry-run preview only (default).",
    ),
});

function registerEditPage(server: McpServer): void {
  server.registerTool(
    "edit-page",
    {
      description:
        "Create or edit a wiki page by title. Destructive. By default runs in " +
        "dry-run mode — previews the target page and proposed diff without " +
        "editing. Set confirm=true to actually edit or create the page. " +
        "summary is required.",
      inputSchema: editPageSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ title, content, summary, minor, bot, confirm }) => {
      try {
        if (!confirm) {
          const preview = await previewEditPage(title, content);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(preview, null, 2),
              },
            ],
          };
        }

        const result = await editPage(
          title,
          content,
          summary,
          minor ?? false,
          bot ?? true,
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "edit-page");
      }
    },
  );
}

/** Input schema for delete-page. Exported for tests. */
export const deletePageSchema = z.object({
  title: z.string().min(1).describe("The title of the page to delete"),
  reason: z
    .string()
    .min(1)
    .describe("Reason for the deletion (required)"),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "Set to true to actually delete. Omit/false = dry-run preview only (default).",
    ),
});

/** Register the delete-page tool (delete a page, with dry-run/confirm). */
function registerDeletePage(server: McpServer): void {
  server.registerTool(
    "delete-page",
    {
      description:
        "Delete a wiki page by title. Destructive. By default runs in dry-run " +
        "mode — fetches the page and returns a preview without deleting. " +
        "Set confirm=true to actually delete the page. reason is required.",
      inputSchema: deletePageSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ title, reason, confirm }) => {
      try {
        if (!confirm) {
          const page = await readPage(title);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    dryRun: true,
                    wouldDelete: true,
                    reason,
                    page: {
                      title: page.title,
                      pageId: page.pageId,
                      contentModel: page.contentModel,
                    },
                    message:
                      "Dry run — page was NOT deleted. Re-call with confirm=true to delete.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const result = await deletePage(title, reason);
        if (!result.success) {
          return toToolError(
            new MediaWikiApiError("delete_failed", "Delete failed"),
            "delete-page",
          );
        }
        return {
          content: [
            {
              type: "text",
              text: `Page '${title}' deleted successfully.`,
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "delete-page");
      }
    },
  );
}

/** Input schema for move-page. Exported for tests. */
export const movePageSchema = z.object({
  fromTitle: z.string().min(1).describe("The current page title"),
  toTitle: z.string().min(1).describe("The new page title"),
  reason: z.string().min(1).describe("Reason for the move (required)"),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "Set to true to actually move. Omit/false = dry-run preview only (default).",
    ),
});

/** Register the move-page tool (move/rename a page, with dry-run/confirm). */
function registerMovePage(server: McpServer): void {
  server.registerTool(
    "move-page",
    {
      description:
        "Move/rename a wiki page from one title to another. Destructive. " +
        "By default runs in dry-run mode — previews the source page without " +
        "moving. Set confirm=true to actually move the page. reason is required.",
      inputSchema: movePageSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ fromTitle, toTitle, reason, confirm }) => {
      try {
        if (!confirm) {
          const page = await readPage(fromTitle);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    dryRun: true,
                    wouldMove: true,
                    fromTitle,
                    toTitle,
                    reason,
                    page: {
                      title: page.title,
                      pageId: page.pageId,
                      contentModel: page.contentModel,
                    },
                    message:
                      "Dry run — page was NOT moved. Re-call with confirm=true to move.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const result = await movePage(fromTitle, toTitle, reason);
        if (!result.success) {
          return toToolError(
            new MediaWikiApiError("move_failed", "Move failed"),
            "move-page",
          );
        }
        return {
          content: [
            {
              type: "text",
              text: `Page '${fromTitle}' moved to '${toTitle}' successfully.`,
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "move-page");
      }
    },
  );
}
