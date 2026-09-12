// src/types.ts

import type { EnvConfig, MediaWikiConfig, ServerConfig } from "./config.js";

export type { EnvConfig, MediaWikiConfig, ServerConfig };

/** A single full-text search result from list=search. */
export interface SearchResult {
  ns: number;
  title: string;
  pageid: number;
  size: number;
  wordcount: number;
  snippet: string;
  timestamp: string;
}

/** Container returned by the Action API search query. */
export interface SearchResponse {
  query?: {
    searchinfo?: {
      totalhits: number;
    };
    search: SearchResult[];
  };
  /** How the paginated traversal ended (see paginateAll). */
  pagination: PaginationMeta;
}

/** A page returned by read-page, combining parse HTML with optional wikitext. */
export interface Page {
  title: string;
  pageId: number;
  content: string;
  wikitext?: string | undefined;
  contentModel?: string | undefined;
}

/** Result of a successful edit/create/delete/move operation. */
export interface MutationResponse {
  success: boolean;
  title?: string | undefined;
  pageId?: number | undefined;
  fromTitle?: string | undefined;
  toTitle?: string | undefined;
  oldRevisionId?: number | undefined;
  newRevisionId?: number | undefined;
  newTimestamp?: string | undefined;
  logId?: number | undefined;
  message?: string | undefined;
}

/** Dry-run preview for an edit operation. */
export interface EditPreview {
  dryRun: true;
  title: string;
  exists: boolean;
  pageId?: number | undefined;
  contentModel?: string | undefined;
  currentSize: number;
  newSize: number;
  sizeDelta: number;
  addedLines: number;
  removedLines: number;
  message: string;
}

/** Shape of a MediaWiki Action API error response. */
export interface MediaWikiApiErrorBody {
  code: string;
  info: string;
  [key: string]: unknown;
}

/** Shape of the login response returned by action=login. */
export interface MediaWikiLoginResponse {
  result: string;
  token?: string;
  lguserid?: number;
  lgusername?: string;
  reason?: string;
}

/** Shape of the token query response. */
export interface MediaWikiTokenResponse {
  query?: {
    tokens?: {
      csrftoken?: string;
    };
  };
}

/**
 * Retry policy for a single hardened Action API request.
 *
 *   - `read`:      the ambient policy. Retries HTTP 429/5xx, timeouts,
 *                  network errors, and API `maxlag` errors.
 *   - `mutation`:  retries ONLY API `maxlag` errors, which are known to be
 *                  rejected before mutation. Ambiguous HTTP 429/5xx, timeout,
 *                  and network failures are never retried, because a write may
 *                  have committed before the failure and a blind retry could
 *                  mutate twice.
 *   - `none`:      no retries of any kind.
 */
export type RequestPolicy = "read" | "mutation" | "none";

/** Options for a single hardened Action API request. */
export interface ApiRequestOptions {
  /** Maximum milliseconds to wait for the HTTP response. */
  timeoutMs?: number;
  /** Maximum response body bytes to buffer. */
  maxBytes?: number;
  /** Number of retry attempts after the first failure. */
  retries?: number;
  /**
   * Retry policy. Defaults to `read` so existing read call sites keep their
   * behaviour; write helpers force `mutation`.
   */
  policy?: RequestPolicy;
  /**
   * Invoked inside the lowest request loop, immediately before every network
   * attempt (the initial attempt and every retry). Write paths use this to
   * re-run existence / SHA-1 / usage conflict guards against the current
   * state so the guard can never be stale on an internal retry or a
   * post-`badtoken` refresh.
   */
  beforeAttempt?: () => void | Promise<void>;
}

/** Result returned by the hardened Action API request wrapper. */
export interface ApiResult {
  /** Parsed JSON response body. */
  data: Record<string, unknown>;
  /** True when the response body exceeded maxBytes and was truncated. */
  truncated?: boolean;
  /** Full content length when truncated (from Content-Length or bytes observed). */
  fullSize?: number;
}

/** Metadata describing how a paginated traversal ended. */
export interface PaginationMeta {
  /** Number of API requests made. */
  pagesFetched: number;
  /** True when the API returned no `continue` — all results were fetched. */
  exhausted: boolean;
  /** True when the traversal stopped early (maxItems/maxPages/wall-clock/truncation/sliced). */
  capped: boolean;
}

/** A `continue` object from the Action API, e.g. { continue: "-||", sroffset: 10 }. */
export type Continue = Record<string, string | number>;

/** Options for a single paginated traversal. */
export interface PaginateOptions {
  /** Maximum total items to return (default: 500). */
  maxItems?: number;
  /** Maximum API requests to make (default: 20). */
  maxPages?: number;
  /** Wall-clock budget in ms for the whole loop (default: 60000). */
  wallClockMs?: number;
  /** Per-response byte cap, passed through to the hardened request wrapper. */
  maxBytes?: number;
}

/** Result of a paginated traversal. */
export interface PaginatedResult<T> extends PaginationMeta {
  items: T[];
}

/** Fixed vocabulary of error codes emitted across the tool boundary. */
export type ToolErrorCode =
  | "not-found"
  | "permission-denied"
  | "badtoken"
  | "ratelimited"
  | "timeout"
  | "api-error"
  | "invalid-input"
  | "missing-required-field"
  | "conflict"
  | "upload-failed"
  | "url-unreachable"
  | "internal";

/** Uniform error payload returned by every tool on failure (isError: true). */
export interface ToolErrorPayload {
  error: {
    /** Fixed vocabulary code, or a MediaWiki API error code passed through. */
    code: ToolErrorCode | string;
    /** Name of the tool that failed. */
    action: string;
    /** Human-readable error message. */
    message: string;
    /** Optional machine-actionable context (e.g. { field }, { fullSize }). */
    details?: Record<string, unknown>;
  };
}

// ---------------------------------------------------------------------------
// Media management types.
// ---------------------------------------------------------------------------

/** One entry from list=allimages (file discovery). */
export interface FileListEntry {
  name: string;
  timestamp: string;
  size: number;
  width?: number | undefined;
  height?: number | undefined;
  url?: string | undefined;
  descriptionurl?: string | undefined;
  mime?: string | undefined;
  sha1?: string | undefined;
}

/** One entry from prop=imageinfo history or metadata. */
export interface FileInfoEntry {
  timestamp: string;
  user?: string | undefined;
  size: number;
  width?: number | undefined;
  height?: number | undefined;
  url?: string | undefined;
  descriptionurl?: string | undefined;
  sha1?: string | undefined;
  mime?: string | undefined;
  comment?: string | undefined;
  archivename?: string | undefined;
  canonicaltitle?: string | undefined;
  thumburl?: string | undefined;
  [key: string]: unknown;
}

/** One file embedded by a page (prop=images). */
export interface PageFileEntry {
  ns: number;
  title: string;
}

/** One page using a file (list=imageusage). */
export interface FileUsageEntry {
  pageid: number;
  ns: number;
  title: string;
}

/** One duplicate file (prop=duplicatefiles). */
export interface DuplicateFileEntry {
  name: string;
  sha1?: string | undefined;
  archive?: string | undefined;
}

/** How a file's bytes are supplied for upload. */
export type UploadSource =
  | { kind: "base64"; value: string }
  | { kind: "path"; value: string }
  | { kind: "url"; value: string };

/** Upload intent: create a new file, or replace the current version. */
export type UploadIntent = "create" | "new-version";

/** Upload warning surfaced by the wiki (normalized). */
export interface UploadWarning {
  code: string;
  message?: string | undefined;
  /** Fields carried by the wiki response for this warning, if any. */
  details?: Record<string, unknown>;
}

/**
 * Evidence returned after an upload is warned/stashed, used to complete it.
 */
export interface StashedFileEvidence {
  fileKey: string;
  /** SHA-1 of the stashed bytes (from prop=stashimageinfo). */
  sha1: string;
  size: number;
  mimeType: string;
  /** Wiki-generated internal storage title recorded at stash time
   * (prop=stashimageinfo), e.g. `File:20260912050441!phpZx2Kyr.png`.
   * Informational only: it is never compared against the destination. */
  canonicalTitle: string;
}

/** Preview of an upload operation (dry-run). */
export interface UploadPreview {
  dryRun: true;
  filename: string;
  intent: UploadIntent;
  exists: boolean;
  /** SHA-1 of the current live file, present when the file exists. */
  currentSha1?: string | undefined;
  currentSize?: number | undefined;
  source: {
    kind: "base64" | "path" | "url";
    bytes?: number | undefined;
    path?: string | undefined;
    url?: string | undefined;
  };
  descriptionText?: string | undefined;
  comment: string;
  message: string;
}

/** Result of a completed direct upload. */
export interface UploadResult {
  success: boolean;
  filename?: string | undefined;
  pageId?: number | undefined;
  newSha1?: string | undefined;
  /** Present when the wiki warned and stashed the upload instead of
   * committing it. */
  warning?: UploadWarning | undefined;
  stashed?: StashedFileEvidence | undefined;
  /** Additional warnings when the wiki reported more than one. */
  additionalWarnings?: UploadWarning[] | undefined;
}

/** Result of completing a stashed upload. */
export interface CompleteUploadResult {
  success: boolean;
  filename?: string | undefined;
  pageId?: number | undefined;
  newRevisionId?: number | undefined;
  newSha1?: string | undefined;
}

/** Result of a file revert (action=filerevert). */
export interface RevertFileResult {
  success: boolean;
  filename?: string | undefined;
  newRevisionId?: number | undefined;
  newSha1?: string | undefined;
  archiveName?: string | undefined;
  message?: string | undefined;
}

/** Result of a file download with MIME metadata. */
export interface DownloadedFile {
  title: string;
  archiveName?: string | undefined;
  mimeType: string;
  size: number;
  /** Raw byte content (base64-encoded by tools when embedding in MCP). */
  bytes: Uint8Array;
}
