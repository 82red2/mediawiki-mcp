// src/mediawiki.ts — MediaWiki Action/REST API client.

import { getConfig } from "./config.js";
import { getLogger } from "./logger.js";
import type {
  MediaWikiApiErrorBody,
  MediaWikiConfig,
  MutationResponse,
  Page,
  SearchResponse,
} from "./types.js";

import packageJson from "../package.json" with { type: "json" };

const USER_AGENT = `mediawiki-mcp/${packageJson.version}`;

/** Error thrown when the MediaWiki API returns an explicit error object. */
export class MediaWikiApiError extends Error {
  code: string;
  info: string;
  extra: Record<string, unknown>;

  constructor(code: string, info: string, extra: Record<string, unknown> = {}) {
    super(`MediaWiki API error ${code}: ${info}`);
    this.name = "MediaWikiApiError";
    this.code = code;
    this.info = info;
    this.extra = extra;
  }
}

/** Minimal cookie jar so the bot session cookie persists across requests. */
class CookieJar {
  private cookies = new Map<string, string>();

  store(headers: Headers): void {
    const setCookies = headers.getSetCookie
      ? headers.getSetCookie()
      : [];
    for (const cookie of setCookies) {
      const [nameValue] = cookie.split(";");
      const eq = nameValue.indexOf("=");
      if (eq > 0) {
        const name = nameValue.slice(0, eq).trim();
        const value = nameValue.slice(eq + 1).trim();
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

/** Fetch wrapper that carries the session cookie jar and redacts secrets in logs. */
async function sessionFetch(
  client: MediaWikiClient,
  input: RequestInfo,
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === "string" ? input : input.toString();
  const headers = new Headers(init?.headers);
  headers.set("User-Agent", USER_AGENT);
  const cookie = client.jar.header();
  if (cookie) {
    headers.set("Cookie", cookie);
  }

  const res = await fetch(url, {
    ...init,
    headers,
  });
  client.jar.store(res.headers);
  return res;
}

export class MediaWikiClient {
  readonly jar = new CookieJar();
  private loggedIn = false;
  private config: MediaWikiConfig;
  private namespaceAliases?: Promise<Map<string, string>> | undefined;

  constructor(config: MediaWikiConfig) {
    this.config = config;
  }

  /**
   * Resolve a user-supplied title that may use a namespace alias (e.g.
   * "Project:Foo" or "WP:Foo") to the canonical MediaWiki form
   * (e.g. "Development:Foo"). Falls back to the original title when:
   *   - the title has no namespace prefix
   *   - the prefix is already a canonical namespace name
   *   - the siteinfo query fails (network error, private wiki, etc.)
   *
   * The siteinfo response is fetched at most once per client and cached.
   */
  async resolveNamespace(title: string): Promise<string> {
    const colon = title.indexOf(":");
    if (colon <= 0) return title;

    const cache = (this.namespaceAliases ??= this.fetchNamespaceAliases());
    let aliases: Map<string, string>;
    try {
      aliases = await cache;
    } catch {
      return title;
    }

    const prefix = title.slice(0, colon);
    const canonical = aliases.get(prefix.toLowerCase());
    if (!canonical) return title;
    return `${canonical}:${title.slice(colon + 1)}`;
  }

  private async fetchNamespaceAliases(): Promise<Map<string, string>> {
    const data = (await this.request({
      action: "query",
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases",
    })) as {
      query?: {
        namespaces?: Record<string, { "*"?: string; canonical?: string }>;
        namespacealiases?: { id: number; alias?: string }[];
      };
    };

    const map = new Map<string, string>();
    const namespaces = data.query?.namespaces ?? {};

    // Build a numeric-id → canonical-name lookup. Some namespaces (Special,
    // Media) have no canonical name; fall back to the localized "*" name.
    const idToCanonical = new Map<number, string>();
    for (const [idStr, ns] of Object.entries(namespaces)) {
      const canonical = ns.canonical ?? ns["*"];
      if (!canonical) continue;
      idToCanonical.set(Number(idStr), canonical);
    }

    // Map every known way to refer to a namespace to its canonical form.
    // Canonical names and "*" names map to themselves; aliases map to the
    // canonical name of their parent namespace.
    for (const ns of Object.values(namespaces)) {
      const canonical = ns.canonical ?? ns["*"];
      if (!canonical) continue;
      map.set(canonical.toLowerCase(), canonical);
      if (ns["*"]) map.set(ns["*"].toLowerCase(), canonical);
    }
    for (const alias of data.query?.namespacealiases ?? []) {
      const aliasName = alias.alias;
      if (!aliasName) continue;
      const canonical = idToCanonical.get(alias.id);
      if (!canonical) continue;
      map.set(aliasName.toLowerCase(), canonical);
    }
    return map;
  }

  private async request(params: Record<string, string>): Promise<unknown> {
    const body = new URLSearchParams({ ...params, format: "json" });
    const res = await sessionFetch(this, this.config.apiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });

    const text = await res.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new MediaWikiApiError(
        "invalid_json",
        `Action API returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`,
      );
    }

    if (data.error) {
      const err = data.error as MediaWikiApiErrorBody;
      throw new MediaWikiApiError(err.code, err.info, err);
    }

    return data;
  }

  async login(): Promise<void> {
    if (this.loggedIn) return;
    if (!this.config.username || !this.config.password) {
      throw new MediaWikiApiError(
        "no_credentials",
        "MEDIAWIKI_USERNAME and MEDIAWIKI_PASSWORD are required for write operations",
      );
    }

    const log = getLogger().child({ operation: "login" });
    log.info("logging in to MediaWiki");

    const step1 = (await this.request({
      action: "login",
      lgname: this.config.username,
      lgpassword: this.config.password,
    })) as { login?: { result: string; token?: string; reason?: string } };

    if (!step1.login) {
      throw new MediaWikiApiError("login_failed", "Login response missing login object");
    }

    if (step1.login.result === "NeedToken") {
      const step2 = (await this.request({
        action: "login",
        lgname: this.config.username,
        lgpassword: this.config.password,
        lgtoken: step1.login.token ?? "",
      })) as { login?: { result: string; reason?: string } };

      if (step2.login?.result !== "Success") {
        throw new MediaWikiApiError(
          step2.login?.result ?? "login_failed",
          step2.login?.reason ?? "Second login step failed",
        );
      }
    } else if (step1.login.result !== "Success") {
      throw new MediaWikiApiError(
        step1.login.result,
        step1.login.reason ?? "Login failed",
      );
    }

    this.loggedIn = true;
    log.info("MediaWiki login successful");
  }

  async getCsrfToken(): Promise<string> {
    const data = (await this.request({
      action: "query",
      meta: "tokens",
      type: "csrf",
    })) as { query?: { tokens?: { csrftoken?: string } } };

    const token = data.query?.tokens?.csrftoken;
    if (!token || token === "+\\") {
      throw new MediaWikiApiError("no_csrf_token", "Could not obtain CSRF token");
    }
    return token;
  }

  /** Execute an Action API request without authenticating first. */
  async apiRequest(params: Record<string, string>): Promise<unknown> {
    return this.request(params);
  }

  /** Fetch a raw URL, carrying the bot session cookies. */
  async rawFetch(
    input: RequestInfo,
    init?: RequestInit,
  ): Promise<Response> {
    return sessionFetch(this, input, init);
  }
}

let _client: MediaWikiClient | undefined;

function getClient(): MediaWikiClient {
  if (!_client) {
    _client = new MediaWikiClient(getConfig().mediawiki);
  }
  return _client;
}

/**
 * Full-text search via the MediaWiki Action API (list=search).
 */
export async function searchPages(
  query: string,
  limit = 10,
): Promise<SearchResponse> {
  const log = getLogger().child({ operation: "searchPages", query, limit });
  log.info("searching pages");

  const client = getClient();
  // If credentials are configured, log in so private wikis can be searched too.
  // Without this, wikis with $wgGroupPermissions['*']['read'] = false return
  // `readapidenied` for anonymous search requests.
  if (getConfig().mediawiki.username && getConfig().mediawiki.password) {
    await client.login();
  }

  const data = (await client.apiRequest({
    action: "query",
    list: "search",
    srsearch: query,
    srlimit: String(limit),
    srprop: "size|wordcount|timestamp|snippet",
  })) as SearchResponse;

  log.info(
    { totalHits: data.query?.searchinfo?.totalhits ?? 0 },
    "search completed",
  );
  return data;
}

/**
 * Read a page by title via the MediaWiki Action API.
 *
 * Uses `action=parse` to fetch rendered HTML, plus `action=query&prop=revisions`
 * for the raw wikitext. This keeps read-page on the same configurable API path as
 * search-pages and avoids the hardcoded REST API endpoint.
 */
export async function readPage(title: string): Promise<Page> {
  const log = getLogger().child({ operation: "readPage", title });
  log.info("reading page");

  const client = getClient();
  // If credentials are configured, log in so private wikis can be read too.
  if (getConfig().mediawiki.username && getConfig().mediawiki.password) {
    await client.login();
  }

  // Resolve namespace aliases (e.g. "Project:Foo" → "Development:Foo") so
  // `read-page` honors the wiki's local alias map. Falls back to the
  // original title if the siteinfo query fails.
  const resolvedTitle = await client.resolveNamespace(title);

  const parseData = (await client.apiRequest({
    action: "parse",
    page: resolvedTitle,
    prop: "text|wikitext|properties|displaytitle",
    redirects: "1",
  })) as {
    parse?: {
      title?: string;
      pageid?: number;
      text?: { ["*"]?: string };
      wikitext?: { ["*"]?: string };
      properties?: Record<string, string>;
    };
  };

  const parse = parseData.parse;
  if (!parse) {
    throw new MediaWikiApiError(
      "page_not_found",
      `Page "${resolvedTitle}" could not be parsed. It may not exist or may have been deleted.`,
    );
  }

  const content = parse.text?.["*"] ?? "";
  const wikitext = parse.wikitext?.["*"];
  const pageId = parse.pageid ?? 0;

  // Fallback: if action=parse didn't return wikitext, try a revisions query.
  let finalWikitext = wikitext;
  if (finalWikitext === undefined) {
    try {
      const revData = (await client.apiRequest({
        action: "query",
        prop: "revisions",
        titles: resolvedTitle,
        rvslots: "main",
        rvprop: "content",
        rvlimit: "1",
      })) as {
        query?: {
          pages?: Record<
            string,
            {
              revisions?: {
                slots?: { main?: { ["*"]?: string } };
              }[];
            }
          >;
        };
      };
      const pages = revData.query?.pages;
      const page = pages ? Object.values(pages)[0] : undefined;
      finalWikitext = page?.revisions?.[0]?.slots?.main?.["*"];
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "failed to fetch wikitext, continuing without it",
      );
    }
  }

  log.info({ pageId }, "page read successfully");
  return {
    title: parse.title ?? title,
    pageId,
    content,
    wikitext: finalWikitext,
    contentModel: parse.properties?.["contentmodel"] ?? "wikitext",
  };
}

/**
 * Edit or create a page by title using the Action API (action=edit).
 */
export async function editPage(
  title: string,
  content: string,
  summary?: string,
  minor?: boolean,
  bot = true,
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "editPage", title });
  log.info("editing page");

  const client = getClient();
  await client.login();
  const token = await client.getCsrfToken();

  const params: Record<string, string> = {
    action: "edit",
    title,
    text: content,
    token,
  };
  if (summary) params.summary = summary;
  if (minor) params.minor = "1";
  if (bot) params.bot = "1";

  const data = (await client.apiRequest(params)) as {
    edit?: {
      result: string;
      pageid?: number;
      title?: string;
      oldrevid?: number;
      newrevid?: number;
      newtimestamp?: string;
      info?: string;
    };
  };

  const edit = data.edit;
  if (!edit || edit.result !== "Success") {
    throw new MediaWikiApiError(
      edit?.result ?? "edit_failed",
      edit?.info ?? "Edit failed",
    );
  }

  log.info(
    { pageId: edit.pageid, newRevisionId: edit.newrevid },
    "page edited successfully",
  );
  return {
    success: true,
    title: edit.title,
    pageId: edit.pageid,
    oldRevisionId: edit.oldrevid,
    newRevisionId: edit.newrevid,
    newTimestamp: edit.newtimestamp,
  };
}

/**
 * Delete a page by title using the Action API (action=delete).
 */
export async function deletePage(title: string): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "deletePage", title });
  log.info("deleting page");

  const client = getClient();
  await client.login();
  const token = await client.getCsrfToken();

  const data = (await client.apiRequest({
    action: "delete",
    title,
    token,
  })) as {
    delete?: {
      title?: string;
      pageid?: number;
      logid?: number;
    };
  };

  const del = data.delete;
  if (!del) {
    throw new MediaWikiApiError("delete_failed", "Delete response missing delete object");
  }

  log.info({ pageId: del.pageid, logId: del.logid }, "page deleted successfully");
  return {
    success: true,
    title: del.title,
    pageId: del.pageid,
    logId: del.logid,
  };
}

/**
 * Move/rename a page by title using the Action API (action=move).
 */
export async function movePage(
  fromTitle: string,
  toTitle: string,
  reason?: string,
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "movePage", fromTitle, toTitle });
  log.info("moving page");

  const client = getClient();
  await client.login();
  const token = await client.getCsrfToken();

  const params: Record<string, string> = {
    action: "move",
    from: fromTitle,
    to: toTitle,
    token,
  };
  if (reason) params.reason = reason;

  const data = (await client.apiRequest(params)) as {
    move?: {
      from?: string;
      to?: string;
      reason?: string;
    };
  };

  const move = data.move;
  if (!move) {
    throw new MediaWikiApiError("move_failed", "Move response missing move object");
  }

  log.info("page moved successfully");
  return {
    success: true,
    fromTitle: move.from,
    toTitle: move.to,
    message: move.reason,
  };
}
