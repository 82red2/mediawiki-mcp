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
import {
  completeFileUpload,
  downloadFile,
  findDuplicateFiles,
  getFileInfo,
  getFileUsage,
  listFiles,
  listPageFiles,
  normalizeFileTitle,
  previewCompleteFileUpload,
  previewUploadFile,
  revertFile,
  uploadFile,
} from "./media.js";
import type { PaginationMeta, ToolErrorPayload } from "./types.js";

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
    case "source-not-allowed":
    case "file-too-large":
    case "invalid_input":
    case "invalid-input":
    case "conflict":
    case "upload-failed":
    case "url-unreachable":
      return code;
    case "page_not_found":
    case "missingtitle":
    case "nosuchpageid":
    case "invalidtitle":
    case "file-not-found":
    case "file-missing":
    case "stash-not-found":
    case "stashedfilenotfound":
    case "filerevert-badversion":
      return "not-found";
    case "protectedpage":
    case "permissiondenied":
    case "readapidenied":
    case "writeapidenied":
    case "permdenied-upload":
    case "upload-disabled":
    case "uploadpermissiondenied":
    case "mustbeadded":
      return "permission-denied";
    case "stashpathinvalid":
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
  registerListFiles(server);
  registerGetFileInfo(server);
  registerListPageFiles(server);
  registerGetFileUsage(server);
  registerFindDuplicateFiles(server);
  registerDownloadFile(server);
}

/** Register write/mutation tools (skipped when READ_ONLY is enabled). */
function registerWriteTools(server: McpServer): void {
  registerEditPage(server);
  registerDeletePage(server);
  registerMovePage(server);
  registerUploadFile(server);
  registerCompleteFileUpload(server);
  registerRevertFile(server);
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
export const deletePageSchema = z
  .object({
    title: z.string().min(1).describe("The title of the page to delete"),
    reason: z
      .string()
      .min(1)
      .describe("Reason for the deletion (required)"),
    expectedSha1: z
      .string()
      .min(1)
      .optional()
      .describe(
        "For File: titles — the current SHA-1 from get-file-info (required " +
        "for File: titles); must still match before the deletion is attempted",
      ),
    acknowledgeUsage: z
      .boolean()
      .optional()
      .describe(
        "For File: titles — set true to confirm the file's usage preview was " +
        "reviewed before deleting an in-use file",
      ),
    confirm: z
      .boolean()
      .optional()
      .describe(
        "Set to true to actually delete. Omit/false = dry-run preview only (default).",
      ),
  })
  .superRefine((data, ctx) => {
    if (/^(file|image):/i.test(data.title) && !data.expectedSha1) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedSha1"],
        message: "expectedSha1 is required when the title is in the File namespace (from get-file-info)",
      });
    }
  });

/** Register the delete-page tool (delete a page, with dry-run/confirm). */
function registerDeletePage(server: McpServer): void {
  server.registerTool(
    "delete-page",
    {
      description:
        "Delete a wiki page by title. Destructive. By default runs in dry-run " +
        "mode — fetches the page and returns a preview without deleting. " +
        "Set confirm=true to actually delete the page. reason is required. " +
        "For File: titles expectedSha1 (from get-file-info) is required and " +
        "re-checked before every attempt; deleting an in-use file requires " +
        "acknowledgeUsage=true (the usage check also runs before every " +
        "attempt, so it can never go stale during retries).",
      inputSchema: deletePageSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ title, reason, expectedSha1, acknowledgeUsage, confirm }) => {
      try {
        if (!confirm) {
          const page = await readPage(title);
          const isFile = /^(file|image):/i.test(page.title);
          let filePreview: Record<string, unknown> | undefined;
          if (isFile) {
            const info = await getFileInfo(page.title, { historyLimit: 100 });
            const usage = await getFileUsage(page.title, { limit: 20 });
            filePreview = {
              exists: info.exists,
              currentSha1: info.current?.sha1,
              currentSize: info.current?.size,
              versionCount: 1 + info.history.length,
              // True when older versions may exist beyond the preview window.
              versionCountExhausted: info.pagination.capped,
              usageCount: usage.usage.length,
              usage: usage.usage.slice(0, 5),
              usagePreviewExhausted: usage.pagination.capped,
              requiresAcknowledgeUsage: usage.usage.length > 0,
            };
          }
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
                    ...(filePreview !== undefined ? { file: filePreview } : {}),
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

        // The unacknowledged in-use check now lives inside deletePage's
        // per-attempt guard, so a file that becomes used between the preview
        // and the request — or during a maxlag/badtoken retry — is still
        // refused. Non-file pages need no guard.
        const result = await deletePage(title, reason, {
          ...(expectedSha1 !== undefined ? { expectedSha1 } : {}),
          ...(acknowledgeUsage !== undefined ? { acknowledgeUsage } : {}),
        });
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
export const movePageSchema = z
  .object({
    fromTitle: z.string().min(1).describe("The current page title"),
    toTitle: z.string().min(1).describe("The new page title"),
    reason: z.string().min(1).describe("Reason for the move (required)"),
    expectedSha1: z
      .string()
      .min(1)
      .optional()
      .describe(
        "For File: titles — the current SHA-1 from get-file-info (required " +
        "for File: titles); must still match before the move is attempted",
      ),
    confirm: z
      .boolean()
      .optional()
      .describe(
        "Set to true to actually move. Omit/false = dry-run preview only (default).",
      ),
  })
  .superRefine((data, ctx) => {
    if (/^(file|image):/i.test(data.fromTitle) && !data.expectedSha1) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedSha1"],
        message: "expectedSha1 is required when the source title is in the File namespace (from get-file-info)",
      });
    }
  });

/** Register the move-page tool (move/rename a page, with dry-run/confirm). */
function registerMovePage(server: McpServer): void {
  server.registerTool(
    "move-page",
    {
      description:
        "Move/rename a wiki page from one title to another. Destructive. " +
        "By default runs in dry-run mode — previews the source page without " +
        "moving. Set confirm=true to actually move the page. reason is " +
        "required. For File: titles expectedSha1 (from get-file-info) is " +
        "required and re-checked before every attempt.",
      inputSchema: movePageSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ fromTitle, toTitle, reason, expectedSha1, confirm }) => {
      try {
        if (!confirm) {
          const page = await readPage(fromTitle);
          const isFile = /^(file|image):/i.test(page.title);
          const result = {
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
            ...(isFile
              ? await getFileInfo(page.title, { historyLimit: 1 }).then((info) => ({
                  file: {
                    exists: info.exists,
                    currentSha1: info.current?.sha1,
                    currentSize: info.current?.size,
                  },
                }))
              : {}),
            message:
              "Dry run — page was NOT moved. Re-call with confirm=true to move.",
          };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2),
              },
            ],
          };
        }

        const result = await movePage(fromTitle, toTitle, reason, {
          ...(expectedSha1 !== undefined ? { expectedSha1 } : {}),
        });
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

// ---------------------------------------------------------------------------
// Media tools.
// ---------------------------------------------------------------------------

function paginationMeta(value: PaginationMeta): PaginationMeta {
  return {
    pagesFetched: value.pagesFetched,
    exhausted: value.exhausted,
    capped: value.capped,
  };
}

/** Register the list-files tool (browse the File namespace). */
function registerListFiles(server: McpServer): void {
  server.registerTool(
    "list-files",
    {
      description:
        "List files in the File namespace, optionally filtered by prefix or " +
        "MIME type, sorted by name or timestamp. Constraints follow the " +
        "MediaWiki allimages API: prefix and name bounds require sort=name " +
        "(direction ascending|descending); timestamp bounds require " +
        "sort=timestamp (direction newer|older). Returns pagination " +
        "metadata.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of files (default: 10)"),
        prefix: z
          .string()
          .min(1)
          .optional()
          .describe("Only files whose name starts with this prefix (sort=name)"),
        mime: z
          .string()
          .min(1)
          .optional()
          .describe("Only files with this MIME type, e.g. application/pdf"),
        sort: z
          .enum(["name", "timestamp"])
          .optional()
          .describe("Sort order of the listing (default: name)"),
        direction: z
          .string()
          .min(1)
          .optional()
          .describe("ascending|descending for sort=name; newer|older for sort=timestamp"),
        fromName: z
          .string()
          .min(1)
          .optional()
          .describe("Only files at or after this name (sort=name)"),
        toName: z
          .string()
          .min(1)
          .optional()
          .describe("Only files at or before this name (sort=name)"),
        fromTimestamp: z
          .string()
          .min(1)
          .optional()
          .describe("Only files at or after this timestamp (sort=timestamp)"),
        toTimestamp: z
          .string()
          .min(1)
          .optional()
          .describe("Only files at or before this timestamp (sort=timestamp)"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) => {
      try {
        const opts: Parameters<typeof listFiles>[0] = {};
        if (args.limit !== undefined) opts.limit = args.limit;
        if (args.prefix !== undefined) opts.prefix = args.prefix;
        if (args.mime !== undefined) opts.mime = args.mime;
        if (args.sort !== undefined) opts.sort = args.sort;
        if (args.direction !== undefined) opts.direction = args.direction;
        if (args.fromName !== undefined) opts.fromName = args.fromName;
        if (args.toName !== undefined) opts.toName = args.toName;
        if (args.fromTimestamp !== undefined) opts.fromTimestamp = args.fromTimestamp;
        if (args.toTimestamp !== undefined) opts.toTimestamp = args.toTimestamp;

        const result = await listFiles(opts);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { files: result.files, pagination: paginationMeta(result.pagination) },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "list-files");
      }
    },
  );
}

/** Register the get-file-info tool (metadata, history, thumbnails). */
function registerGetFileInfo(server: McpServer): void {
  server.registerTool(
    "get-file-info",
    {
      description:
        "Read a file's current metadata (size, dimensions, MIME type, SHA-1, " +
        "uploader, URLs) plus optionally its upload history (each entry with " +
        "archive name for revert/download), and optional thumbnail URLs. " +
        "History is bounded by historyLimit and returns pagination metadata.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The file title, e.g. Example.png"),
        historyLimit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum history entries to fetch (default: 5)"),
        thumbWidth: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .optional()
          .describe("If set, also return thumbnail URLs at this width"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ title, historyLimit, thumbWidth }) => {
      try {
        const result = await getFileInfo(
          title,
          {
            ...(historyLimit !== undefined ? { historyLimit } : {}),
            ...(thumbWidth !== undefined ? { thumbWidth } : {}),
          },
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
        return toToolError(err, "get-file-info");
      }
    },
  );
}

/** Register the list-page-files tool (files embedded by a page). */
function registerListPageFiles(server: McpServer): void {
  server.registerTool(
    "list-page-files",
    {
      description:
        "List the files embedded by a page (prop=images). The page title is " +
        "an arbitrary title; returned file titles are normalized to the " +
        "canonical File: form.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The page title"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of files (default: 10)"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ title, limit }) => {
      try {
        const result = await listPageFiles(title, { ...(limit !== undefined ? { limit } : {}) });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { title: result.title, files: result.files, pagination: paginationMeta(result.pagination) },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "list-page-files");
      }
    },
  );
}

/** Register the get-file-usage tool (pages using a file). */
function registerGetFileUsage(server: McpServer): void {
  server.registerTool(
    "get-file-usage",
    {
      description:
        "List the pages that embed a file (list=imageusage), with page IDs " +
        "and titles. Returns pagination metadata.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The file title"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of pages (default: 10)"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ title, limit }) => {
      try {
        const result = await getFileUsage(title, { ...(limit !== undefined ? { limit } : {}) });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { title: result.title, usage: result.usage, pagination: paginationMeta(result.pagination) },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "get-file-usage");
      }
    },
  );
}

/** Register the find-duplicate-files tool. */
function registerFindDuplicateFiles(server: McpServer): void {
  server.registerTool(
    "find-duplicate-files",
    {
      description:
        "Find files that are byte-for-byte duplicates of the given file " +
        "(prop=duplicatefiles). Excludes the file itself. Returns " +
        "pagination metadata.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The file title"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of duplicates (default: 10)"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ title, limit }) => {
      try {
        const result = await findDuplicateFiles(title, { ...(limit !== undefined ? { limit } : {}) });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { title: result.title, duplicates: result.duplicates, pagination: paginationMeta(result.pagination) },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "find-duplicate-files");
      }
    },
  );
}

/** Register the download-file tool (current or archived bytes). */
function registerDownloadFile(server: McpServer): void {
  server.registerTool(
    "download-file",
    {
      description:
        "Download the current or an archived version of a file as base64 " +
        "bytes together with MIME metadata. Session cookies are only sent to " +
        "the wiki's own origin; cross-origin file URLs are fetched without " +
        "credentials. The transfer cap applies while streaming.",
      inputSchema: z.object({
        title: z.string().min(1).describe("The file title"),
        archiveName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Archive name of a historical version (from get-file-info). " +
            "Omit for the current version.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
      },
      outputSchema: z.object({
        title: z.string(),
        archiveName: z.string().optional(),
        mimeType: z.string(),
        size: z.number().int(),
        base64: z.string().describe("Base64-encoded file bytes"),
      }),
    },
    async ({ title, archiveName }) => {
      try {
        const result = await downloadFile(title, {
          ...(archiveName !== undefined ? { archiveName } : {}),
        });
        const base64 = Buffer.from(result.bytes).toString("base64");
        // structuredContent is REQUIRED whenever an outputSchema is
        // advertised — the SDK rejects successful calls without it. The
        // binary payload rides in the resource content block using the
        // protocol's blob representation (base64), and the declared fields
        // are mirrored in structuredContent for clients consuming it.
        return {
          content: [
            {
              type: "resource",
              resource: {
                uri: result.archiveName
                  ? `file:///wiki/${encodeURIComponent(result.title)}#${encodeURIComponent(result.archiveName)}`
                  : `file:///wiki/${encodeURIComponent(result.title)}`,
                mimeType: result.mimeType,
                blob: base64,
              },
            },
          ],
          structuredContent: {
            title: result.title,
            ...(result.archiveName !== undefined ? { archiveName: result.archiveName } : {}),
            mimeType: result.mimeType,
            size: result.size,
            base64,
          },
        };
      } catch (err) {
        return toToolError(err, "download-file");
      }
    },
  );
}

/** Input schema for upload-file. Exported for tests. */
export const uploadFileSchema = z
  .object({
    filename: z.string().min(1).describe("Target file name, e.g. Example.png"),
    intent: z
      .enum(["create", "new-version"])
      .describe("create = new file; new-version = replace an existing file"),
    source: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("base64"),
        value: z.string().min(1).describe("Base64-encoded file bytes"),
      }),
      z.object({
        kind: z.literal("path"),
        value: z.string().min(1).describe("Absolute path inside a configured MEDIAWIKI_FILE_ROOTS root (Linux)"),
      }),
      z.object({
        kind: z.literal("url"),
        value: z.string().min(1).describe("https URL whose host is allowlisted in MEDIAWIKI_UPLOAD_URL_HOSTS"),
      }),
    ]),
    comment: z
      .string()
      .min(1)
      .describe("Upload comment stored in the file history (required)"),
    descriptionText: z
      .string()
      .min(1)
      .optional()
      .describe("File-page description/licence wikitext (required for create; forbidden for new-version)"),
    expectedCurrentSha1: z
      .string()
      .min(1)
      .optional()
      .describe("SHA-1 of the current version from get-file-info (required for new-version; forbidden for create)"),
    confirm: z
      .boolean()
      .optional()
      .describe("Set to true to upload. Omit/false = dry-run preview only (default)."),
  })
  .superRefine((data, ctx) => {
    const create = data.intent === "create";
    if (create) {
      if (data.expectedCurrentSha1 !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedCurrentSha1"],
          message: "expectedCurrentSha1 is only valid for intent=new-version",
        });
      }
      if (!data.descriptionText) {
        ctx.addIssue({
          code: "custom",
          path: ["descriptionText"],
          message: "descriptionText is required for intent=create",
        });
      }
    } else {
      if (!data.expectedCurrentSha1) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedCurrentSha1"],
          message: "expectedCurrentSha1 is required for intent=new-version (from the dry-run preview)",
        });
      }
      if (data.descriptionText !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["descriptionText"],
          message: "descriptionText is only valid for intent=create",
        });
      }
    }
  });

/** Register the upload-file tool. */
function registerUploadFile(server: McpServer): void {
  server.registerTool(
    "upload-file",
    {
      description:
        "Upload a file from base64 bytes, a configured local path, or an " +
        "allowlisted https URL. Requires an explicit intent (create or " +
        "new-version) and a comment. Base64/path byte counts are capped by " +
        "MEDIAWIKI_MAX_TRANSFER_BYTES before any decode or transfer; URL " +
        "uploads are fetched by the wiki itself. Warnings are never ignored: " +
        "a warned upload is not committed and returns stash evidence to " +
        "complete deliberately with complete-file-upload. By default runs in " +
        "dry-run mode and uploads nothing.",
      inputSchema: uploadFileSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async (args) => {
      try {
        const { filename, intent, source, comment, descriptionText, expectedCurrentSha1, confirm } = args;
        if (!confirm) {
          const preview = await previewUploadFile({ filename, intent, source, comment });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(preview, null, 2),
              },
            ],
          };
        }

        const result = await uploadFile({
          filename,
          intent,
          source,
          comment,
          ...(descriptionText !== undefined ? { descriptionText } : {}),
          ...(expectedCurrentSha1 !== undefined ? { expectedCurrentSha1 } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "upload-file");
      }
    },
  );
}

/** Input schema for complete-file-upload. Exported for tests. */
export const completeFileUploadSchema = z
  .object({
    fileKey: z.string().min(1).describe("Stash file key returned with the warned upload"),
    filename: z.string().min(1).describe("Target file name, must match the warned upload"),
    intent: z
      .enum(["create", "new-version"])
      .describe("Must match the intent of the original upload"),
    comment: z
      .string()
      .min(1)
      .describe("Upload comment stored in the file history (required)"),
    acknowledgedWarnings: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "Warning codes from the warned upload that the caller has reviewed " +
        "(caller attestation; the stateless server cannot verify against the " +
        "original set)",
      ),
    expectedStashSha1: z
      .string()
      .min(1)
      .describe("SHA-1 of the stashed bytes, from the upload-file warning evidence (required)"),
    expectedSize: z
      .number()
      .int()
      .min(0)
      .describe("Byte size of the stashed bytes, from the warning evidence (required)"),
    expectedMimeType: z
      .string()
      .min(1)
      .describe("MIME type of the stashed bytes, from the warning evidence (required)"),
    expectedFilename: z
      .string()
      .min(1)
      .describe("Filename from the warning evidence; must match filename (required)"),
    expectedCurrentSha1: z
      .string()
      .min(1)
      .optional()
      .describe("SHA-1 of the current version (required for new-version; forbidden for create)"),
    descriptionText: z
      .string()
      .min(1)
      .optional()
      .describe("File-page wikitext (required for create; forbidden for new-version)"),
    confirm: z
      .boolean()
      .optional()
      .describe("Set to true to complete. Omit/false = dry-run preview only (default)."),
  })
  .superRefine((data, ctx) => {
    const create = data.intent === "create";
    if (create) {
      if (data.expectedCurrentSha1 !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedCurrentSha1"],
          message: "expectedCurrentSha1 is only valid for intent=new-version",
        });
      }
      if (!data.descriptionText) {
        ctx.addIssue({
          code: "custom",
          path: ["descriptionText"],
          message: "descriptionText is required for intent=create",
        });
      }
    } else {
      if (!data.expectedCurrentSha1) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedCurrentSha1"],
          message: "expectedCurrentSha1 is required for intent=new-version",
        });
      }
      if (data.descriptionText !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["descriptionText"],
          message: "descriptionText is only valid for intent=create",
        });
      }
    }
  });

/** Register the complete-file-upload tool. */
function registerCompleteFileUpload(server: McpServer): void {
  server.registerTool(
    "complete-file-upload",
    {
      description:
        "Complete a stashed upload from an earlier warned upload-file call. " +
        "The stash is re-read (prop=stashimageinfo) and compared against the " +
        "expected evidence (SHA-1, size, MIME, filename); any mismatch fails " +
        "with conflict. The wiki's generated internal stash title is " +
        "informational and is never used to bind the destination. " +
        "acknowledgedWarnings is a caller attestation of the " +
        "warning codes. The intent guard from upload-file applies: create " +
        "asserts the target stays absent; new-version re-checks " +
        "expectedCurrentSha1 before every attempt. By default runs in " +
        "dry-run mode and completes nothing.",
      inputSchema: completeFileUploadSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async (args) => {
      try {
        const {
          fileKey,
          filename,
          intent,
          comment,
          acknowledgedWarnings,
          expectedStashSha1,
          expectedSize,
          expectedMimeType,
          expectedFilename,
          expectedCurrentSha1,
          descriptionText,
          confirm,
        } = args;

        if (!confirm) {
          // Dry run performs exactly the same checks as the confirmed path:
          // stash existence + evidence comparison (SHA-1, size, MIME),
          // expectedFilename binding, and the
          // create/new-version target guard. It never sends the completion
          // request, so `wouldComplete` is only meaningful after the checks
          // pass.
          const preview = await previewCompleteFileUpload({
            fileKey,
            filename,
            intent,
            comment,
            acknowledgedWarnings,
            expectedStashSha1,
            expectedSize,
            expectedMimeType,
            expectedFilename,
            ...(expectedCurrentSha1 !== undefined ? { expectedCurrentSha1 } : {}),
            ...(descriptionText !== undefined ? { descriptionText } : {}),
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(preview, null, 2),
              },
            ],
          };
        }

        const result = await completeFileUpload({
          fileKey,
          filename,
          intent,
          comment,
          acknowledgedWarnings,
          expectedStashSha1,
          expectedSize,
          expectedMimeType,
          expectedFilename,
          ...(expectedCurrentSha1 !== undefined ? { expectedCurrentSha1 } : {}),
          ...(descriptionText !== undefined ? { descriptionText } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "complete-file-upload");
      }
    },
  );
}

/** Input schema for revert-file. Exported for tests. */
export const revertFileSchema = z
  .object({
    filename: z.string().min(1).describe("The file title to revert"),
    archiveName: z
      .string()
      .min(1)
      .describe("Archive name of the version to restore (from get-file-info history)"),
    comment: z
      .string()
      .min(1)
      .describe("Revert comment stored in the file history (required)"),
    expectedCurrentSha1: z
      .string()
      .min(1)
      .describe("SHA-1 of the current version from get-file-info (required; re-checked before every attempt)"),
    confirm: z
      .boolean()
      .optional()
      .describe("Set to true to revert. Omit/false = dry-run preview only (default)."),
  });

/** Register the revert-file tool. */
function registerRevertFile(server: McpServer): void {
  server.registerTool(
    "revert-file",
    {
      description:
        "Revert a file to one of its archived versions (action=filerevert). " +
        "archiveName comes from get-file-info history. Requires " +
        "expectedCurrentSha1 (from get-file-info); it is re-checked " +
        "immediately before every network attempt. By default runs in " +
        "dry-run mode and reverts nothing.",
      inputSchema: revertFileSchema,
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ filename, archiveName, comment, expectedCurrentSha1, confirm }) => {
      try {
        if (!confirm) {
          const info = await getFileInfo(filename, { historyLimit: 100 });
          const entry = info.history.find(
            (h) => h.archivename === archiveName,
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    dryRun: true,
                    wouldRevert: true,
                    filename: normalizeFileTitle(filename),
                    archiveName,
                    found: entry !== undefined,
                    archive: entry
                      ? {
                          timestamp: entry.timestamp,
                          size: entry.size,
                          sha1: entry.sha1,
                        }
                      : undefined,
                    currentSha1: info.current?.sha1,
                    message:
                      "Dry run — file was NOT reverted. Re-call with confirm=true to revert.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const result = await revertFile({
          filename,
          archiveName,
          comment,
          expectedCurrentSha1,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return toToolError(err, "revert-file");
      }
    },
  );
}
