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
}

/** Latest revision summary returned by the REST page metadata endpoint. */
export interface LatestRevision {
  id: number;
  timestamp: string;
}

/** Raw REST API response from /page/{title}. */
export interface RestPage {
  id: number;
  key: string;
  title: string;
  latest: LatestRevision;
  content_model: string;
  license: Record<string, unknown>;
  html_url: string;
}

/** A page returned by read-page, combining REST HTML with optional wikitext. */
export interface Page {
  title: string;
  pageId: number;
  content: string;
  wikitext?: string | undefined;
  contentModel?: string | undefined;
  key?: string | undefined;
  latest?: LatestRevision | undefined;
  license?: Record<string, unknown> | undefined;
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
