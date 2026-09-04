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

/** Options for a single hardened Action API request. */
export interface ApiRequestOptions {
  /** Maximum milliseconds to wait for the HTTP response. */
  timeoutMs?: number;
  /** Maximum response body bytes to buffer. */
  maxBytes?: number;
  /** Number of retry attempts after the first failure. */
  retries?: number;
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
