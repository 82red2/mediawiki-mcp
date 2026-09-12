// src/mediawiki.ts — MediaWiki Action/REST API client.

import { getConfig } from "./config.js";
import { getLogger } from "./logger.js";
import type {
  ApiRequestOptions,
  ApiResult,
  Continue,
  EditPreview,
  MediaWikiApiErrorBody,
  MediaWikiConfig,
  MutationResponse,
  Page,
  PaginateOptions,
  PaginatedResult,
  SearchResponse,
  SearchResult,
} from "./types.js";

import packageJson from "../package.json" with { type: "json" };

const USER_AGENT = `mediawiki-mcp/${packageJson.version}`;
const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
const CSRF_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNetworkError(err: Error): boolean {
  // Node fetch (undici) surfaces network failures as TypeError("fetch
  // failed") carrying the real error in `cause`; node:http raises
  // ERR_SOCKET_*/ECONN* errors directly. Match on those shapes instead of
  // scanning the whole message, so a MediaWiki API error whose code merely
  // CONTAINS a substring like "enotfound" (e.g. stashedfilenotfound) can
  // never be mistaken for a network failure and retried.
  const cause = (err as { cause?: unknown }).cause;
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code: unknown }).code)
      : "";
  if (causeCode !== "") {
    const upper = causeCode.toUpperCase();
    if (
      upper.startsWith("ECONN") ||
      upper === "ENOTFOUND" ||
      upper === "ETIMEDOUT" ||
      upper === "ENETUNREACH" ||
      upper === "EHOSTUNREACH" ||
      upper === "EAI_AGAIN" ||
      upper.startsWith("ERR_SOCKET")
    ) {
      return true;
    }
  }

  const msg = err.message.toLowerCase();
  return (
    msg.startsWith("fetch failed") ||
    msg.startsWith("network error") ||
    msg.startsWith("socket") ||
    msg.startsWith("connect econn") ||
    msg.startsWith("getaddrinfo")
  );
}

/** Strip credentials from a URL for use in error payloads and logs. */
function redactHref(href: string): string {
  try {
    const parsed = new URL(href);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "[malformed URL]";
  }
}

/** Count how many lines would be added and removed by a text replacement. */
function computeLineDiff(
  oldText: string,
  newText: string,
): { added: number; removed: number } {
  const normalize = (line: string) => line.trimEnd();
  const oldLines = oldText === "" ? [] : oldText.split(/\r?\n/).map(normalize);
  const newLines = newText === "" ? [] : newText.split(/\r?\n/).map(normalize);

  const countMap = (lines: string[]): Map<string, number> => {
    const map = new Map<string, number>();
    for (const line of lines) {
      map.set(line, (map.get(line) ?? 0) + 1);
    }
    return map;
  };

  const oldCounts = countMap(oldLines);
  const newCounts = countMap(newLines);

  let added = 0;
  for (const [line, count] of newCounts) {
    const oldCount = oldCounts.get(line) ?? 0;
    if (count > oldCount) {
      added += count - oldCount;
    }
  }

  let removed = 0;
  for (const [line, count] of oldCounts) {
    const newCount = newCounts.get(line) ?? 0;
    if (count > newCount) {
      removed += count - newCount;
    }
  }

  return { added, removed };
}

/** Error thrown when the MediaWiki API returns an explicit error object. */
export class MediaWikiApiError extends Error {
  code: string;
  info: string;
  extra: Record<string, unknown>;

  constructor(
    code: string,
    info: string,
    extra: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(`MediaWiki API error ${code}: ${info}`, options);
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
  private csrfToken: { value: string; fetchedAt: number } | undefined;

  constructor(config: MediaWikiConfig) {
    this.config = config;
  }

  /** Whether the client was constructed with credentials (private wikis). */
  get hasCredentials(): boolean {
    return (
      this.config.username !== undefined && this.config.password !== undefined
    );
  }

  /**
   * Media-transfer policy used by the media tools: transfer caps, allowed
   * file roots, allowed upload URL hosts, and the wiki origin.
   */
  get mediaPolicy(): {
    maxTransferBytes: number;
    fileRoots: string[];
    uploadUrlHosts: string[];
    wikiUrl: string;
    httpTimeoutMs: number;
  } {
    return {
      maxTransferBytes: this.config.maxTransferBytes,
      fileRoots: this.config.fileRoots,
      uploadUrlHosts: this.config.uploadUrlHosts,
      wikiUrl: this.config.url,
      httpTimeoutMs: this.config.httpTimeoutMs,
    };
  }

  /**
   * Resolve a user-supplied title that may use a namespace alias (e.g.
   * "Project:Foo" or "WP:Foo") to the canonical MediaWiki form
   * (e.g. "Development:Foo"). Falls back to the original title when:
   *   - the title has no namespace prefix
   *   - the prefix is already a canonical namespace name
   *   - the siteinfo query fails (network error, private wiki, etc.)
   */
  async resolveNamespace(title: string): Promise<string> {
    const colon = title.indexOf(":");
    if (colon <= 0) return title;

    let aliases: Map<string, string>;
    try {
      aliases = await this.loadNamespaceAliases();
    } catch {
      return title;
    }

    const prefix = title.slice(0, colon);
    const canonical = aliases.get(prefix.toLowerCase());
    if (!canonical) return title;
    return `${canonical}:${title.slice(colon + 1)}`;
  }

  /**
   * Fail-closed namespace resolution for destructive operations.
   *
   * Authenticates FIRST when credentials are configured (private wikis
   * reject anonymous siteinfo with `readapidenied`) and only then performs
   * the namespace lookup. Unlike {@link resolveNamespace}, a failed login or
   * siteinfo lookup is NOT tolerated: a localized File-namespace alias
   * (Datei:, Fichier:, …) that fails to resolve would otherwise be treated
   * as an ordinary page and skip the destructive file guards (expectedSha1,
   * usage acknowledgement). Any failure is surfaced instead of silently
   * proceeding with the raw title.
   */
  async resolveNamespaceStrict(title: string): Promise<string> {
    const colon = title.indexOf(":");
    if (colon <= 0) return title;

    // Complete login successfully BEFORE the namespace lookup begins. A
    // login failure on a destructive path is never swallowed.
    if (this.hasCredentials) {
      try {
        await this.login();
      } catch (err) {
        throw new MediaWikiApiError(
          "request_failed",
          `Could not authenticate to resolve the namespace for "${title}"; refusing the destructive operation`,
          { title },
          { cause: err instanceof Error ? err : undefined },
        );
      }
    }

    let aliases: Map<string, string>;
    try {
      aliases = await this.loadNamespaceAliases();
    } catch (err) {
      throw new MediaWikiApiError(
        "request_failed",
        `Could not resolve the namespace for "${title}"; refusing the destructive operation`,
        { title },
        { cause: err instanceof Error ? err : undefined },
      );
    }

    const prefix = title.slice(0, colon);
    const canonical = aliases.get(prefix.toLowerCase());
    if (!canonical) return title;
    return `${canonical}:${title.slice(colon + 1)}`;
  }

  /**
   * Fetch (or reuse) the cached namespace alias map.
   *
   * A rejected promise is evicted from the cache — both when an existing
   * cached rejection is observed and when a fresh fetch fails — so an
   * anonymous `readapidenied` failure can never poison a later authenticated
   * lookup. Eviction also allows the current call to retry once with a fresh
   * request after discarding a stale rejection.
   */
  private async loadNamespaceAliases(): Promise<Map<string, string>> {
    const cached = this.namespaceAliases;
    if (cached !== undefined) {
      try {
        return await cached;
      } catch {
        if (this.namespaceAliases === cached) {
          this.namespaceAliases = undefined;
        }
        // Fall through and retry with a fresh, possibly authenticated,
        // request.
      }
    }

    const promise = this.fetchNamespaceAliases();
    this.namespaceAliases = promise;
    // Attach a no-op handler so a rejection between creation and the await
    // below can never surface as an unhandled rejection.
    promise.catch(() => undefined);
    try {
      return await promise;
    } catch (err) {
      if (this.namespaceAliases === promise) {
        this.namespaceAliases = undefined;
      }
      throw err;
    }
  }

  private async fetchNamespaceAliases(): Promise<Map<string, string>> {
    const data = (await this.request({
      action: "query",
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases",
    })).data as {
      query?: {
        namespaces?: Record<string, { "*"?: string; canonical?: string }>;
        namespacealiases?: { id: number; alias?: string }[];
      };
    };

    const namespaces = data.query?.namespaces;
    // A siteinfo response always describes the wiki's namespaces (at minimum
    // the main namespace). An empty or missing map means the lookup did not
    // actually succeed — malformed payload, proxy truncation, a cached error
    // page — so fail the fetch. Fail-open callers fall back to the original
    // title; fail-closed destructive callers refuse the operation.
    if (!namespaces || Object.keys(namespaces).length === 0) {
      throw new MediaWikiApiError(
        "request_failed",
        "siteinfo response did not contain a namespace map",
      );
    }

    const map = new Map<string, string>();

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

  private async request(
    params: Record<string, string>,
    opts: ApiRequestOptions = {},
  ): Promise<ApiResult> {
    const timeoutMs = opts.timeoutMs ?? this.config.httpTimeoutMs;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRetries = opts.retries ?? 3;
    const policy = opts.policy ?? "read";

    // Always include maxlag so the wiki can throttle us politely.
    const body = new URLSearchParams({ ...params, format: "json", maxlag: "5" });
    const startedAt = Date.now();
    const totalDeadlineMs = Math.min(timeoutMs * 2, 60000);

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Guards run immediately before every network attempt — the initial
      // attempt, internal retries, and (for writes) the post-badtoken
      // refresh — so they can never observe stale state.
      if (opts.beforeAttempt) {
        await opts.beforeAttempt();
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await sessionFetch(this, this.config.apiEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body,
          signal: controller.signal,
        });

        // The abort timer stays armed while the body streams; it is cleared
        // only after the response has been fully read (or failed), so a
        // stalled or trickling body still aborts — the same guarantee the
        // multipart path provides.
        if (!res.ok) {
          // Discard/cancel the (possibly stale) body so the connection
          // returns to the pool instead of staying occupied while a failed
          // response trickles in.
          await res.body?.cancel().catch(() => undefined);
          clearTimeout(timer);

          const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
          // Ambiguous HTTP failures are never retried for mutation policies:
          // a write may have committed before the failure, and a blind retry
          // could mutate twice (see the upload doc comment).
          if (retryable && policy === "read") {
            lastError = new MediaWikiApiError(
              res.status === 429 ? "ratelimited" : "server_error",
              `HTTP ${res.status}: ${res.statusText}`,
            );
            if (attempt < maxRetries) {
              const delayMs = this.computeRetryDelay({
                attempt,
                reason: res.status === 429 ? "ratelimited" : "server_error",
                retryAfterHeader: res.headers.get("retry-after") ?? undefined,
                startedAt,
                totalDeadlineMs,
              });
              if (delayMs > 0) {
                await sleep(delayMs);
                continue;
              }
            }
          }
          throw new MediaWikiApiError(
            "http_error",
            `HTTP ${res.status}: ${res.statusText}`,
          );
        }

        let data: Record<string, unknown>;
        let truncated: boolean | undefined;
        let fullSize: number | undefined;
        try {
          const body = await this.readJsonResponse(res, maxBytes);
          data = body.data;
          truncated = body.truncated;
          fullSize = body.fullSize;
        } finally {
          clearTimeout(timer);
        }

        if (data.error) {
          const err = data.error as MediaWikiApiErrorBody;
          // maxlag is the one failure known to be rejected before mutation,
          // so it is the only API error retried under the mutation policy.
          if (err.code === "maxlag" && policy !== "none" && attempt < maxRetries) {
            lastError = new MediaWikiApiError(err.code, err.info, err);
            const delayMs = this.computeRetryDelay({
              attempt,
              reason: "maxlag",
              retryAfterHeader: undefined,
              startedAt,
              totalDeadlineMs,
            });
            if (delayMs > 0) {
              await sleep(delayMs);
              continue;
            }
          }
          throw new MediaWikiApiError(err.code, err.info, err);
        }

        const result: ApiResult = { data };
        if (truncated !== undefined) result.truncated = truncated;
        if (fullSize !== undefined) result.fullSize = fullSize;
        return result;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;

        if (err instanceof Error && err.name === "AbortError") {
          if (policy === "read" && attempt < maxRetries) {
            const delayMs = this.computeRetryDelay({
              attempt,
              reason: "timeout",
              retryAfterHeader: undefined,
              startedAt,
              totalDeadlineMs,
            });
            if (delayMs > 0) {
              await sleep(delayMs);
              continue;
            }
          }
          throw new MediaWikiApiError(
            "timeout",
            `Request timed out after ${timeoutMs}ms`,
          );
        }

        if (err instanceof Error && isNetworkError(err)) {
          if (policy === "read" && attempt < maxRetries) {
            const delayMs = this.computeRetryDelay({
              attempt,
              reason: "network",
              retryAfterHeader: undefined,
              startedAt,
              totalDeadlineMs,
            });
            if (delayMs > 0) {
              await sleep(delayMs);
              continue;
            }
          }
        }

        // Non-retryable error — surface it immediately.
        throw err;
      }
    }

    throw this.toError(lastError, "Request failed after retries");
  }

  private computeRetryDelay(opts: {
    attempt: number;
    reason: "ratelimited" | "server_error" | "maxlag" | "timeout" | "network";
    retryAfterHeader: string | undefined;
    startedAt: number;
    totalDeadlineMs: number;
  }): number {
    const remainingMs = opts.totalDeadlineMs - (Date.now() - opts.startedAt);
    if (remainingMs <= 0) return 0;

    let baseMs: number;
    if (opts.reason === "ratelimited" && opts.retryAfterHeader) {
      const seconds = parseInt(opts.retryAfterHeader, 10);
      if (!Number.isNaN(seconds) && seconds > 0) {
        baseMs = seconds * 1000;
        return Math.min(baseMs, remainingMs);
      }
    }

    if (opts.reason === "maxlag") {
      baseMs = 5000;
    } else {
      baseMs = 1000 * 2 ** opts.attempt;
    }

    return Math.min(baseMs, remainingMs);
  }

  private toError(lastError: unknown, fallback: string): Error {
    if (lastError instanceof Error) return lastError;
    return new MediaWikiApiError("request_failed", fallback);
  }

  private async readJsonResponse(
    res: Response,
    maxBytes: number,
  ): Promise<{ data: Record<string, unknown>; truncated?: boolean; fullSize?: number }> {
    const contentLengthHeader = res.headers.get("content-length");
    const contentLength = contentLengthHeader
      ? parseInt(contentLengthHeader, 10)
      : undefined;

    const reader = res.body?.getReader();
    let text = "";
    let bytesRead = 0;
    let truncated = false;

    if (reader) {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        bytesRead += value.length;

        if (truncated) {
          // We already crossed the cap; just count bytes so we can report size.
          continue;
        }

        if (bytesRead > maxBytes) {
          truncated = true;
          continue;
        }

        text += decoder.decode(value, { stream: true });
      }
      if (!truncated) {
        text += decoder.decode(); // flush remaining bytes
      }
    } else {
      const fallback = await res.text();
      if (fallback.length > maxBytes) {
        return {
          data: { truncated: true },
          truncated: true,
          fullSize: contentLength ?? fallback.length,
        };
      }
      text = fallback;
    }

    if (truncated) {
      return {
        data: { truncated: true, fullSize: contentLength ?? bytesRead },
        truncated: true,
        fullSize: contentLength ?? bytesRead,
      };
    }

    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      return { data };
    } catch {
      throw new MediaWikiApiError(
        "invalid_json",
        `Action API returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`,
      );
    }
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
    })).data as { login?: { result: string; token?: string; reason?: string } };

    if (!step1.login) {
      throw new MediaWikiApiError("login_failed", "Login response missing login object");
    }

    if (step1.login.result === "NeedToken") {
      const step2 = (await this.request({
        action: "login",
        lgname: this.config.username,
        lgpassword: this.config.password,
        lgtoken: step1.login.token ?? "",
      })).data as { login?: { result: string; reason?: string } };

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

  private async fetchCsrfToken(): Promise<string> {
    const data = (await this.request({
      action: "query",
      meta: "tokens",
      type: "csrf",
    })).data as { query?: { tokens?: { csrftoken?: string } } };

    const token = data.query?.tokens?.csrftoken;
    if (!token || token === "+\\") {
      throw new MediaWikiApiError("no_csrf_token", "Could not obtain CSRF token");
    }
    return token;
  }

  async getCsrfToken(): Promise<string> {
    if (
      this.csrfToken &&
      Date.now() - this.csrfToken.fetchedAt < CSRF_TOKEN_TTL_MS
    ) {
      return this.csrfToken.value;
    }
    const value = await this.fetchCsrfToken();
    this.csrfToken = { value, fetchedAt: Date.now() };
    return value;
  }

  invalidateCsrfToken(): void {
    this.csrfToken = undefined;
  }

  /**
   * Execute a write action with automatic CSRF token refresh.
   *
   * If the API rejects the token with `badtoken`, the cache is invalidated,
   * a fresh token is fetched, and the write is retried exactly once.
   * Genuine auth failures fail fast after the single retry.
   *
   * Requests run under the `mutation` retry policy: only API `maxlag` errors
   * are retried internally, never ambiguous HTTP 429/5xx/timeout/network
   * failures. `beforeAttempt`, when supplied, is invoked inside the request
   * loop immediately before every network attempt — the initial attempt, any
   * internal `maxlag` retry, and the post-`badtoken` refresh — so conflict
   * guards (existence / SHA-1 / usage) always observe current state.
   */
  async executeWrite<T>(
    action: string,
    params: Record<string, string>,
    buildResult: (data: Record<string, unknown>) => T,
    opts: ApiRequestOptions = {},
  ): Promise<T> {
    await this.login();
    let token = await this.getCsrfToken();

    // exactOptionalPropertyTypes keeps presence explicit.
    const requestOpts: ApiRequestOptions = {
      policy: "mutation",
      retries: opts.retries ?? 3,
    };
    if (opts.beforeAttempt !== undefined) {
      requestOpts.beforeAttempt = opts.beforeAttempt;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await this.apiRequestData(
          { ...params, token },
          requestOpts,
        );
        return buildResult(data);
      } catch (err) {
        if (err instanceof MediaWikiApiError && err.code === "badtoken") {
          if (attempt === 0) {
            this.invalidateCsrfToken();
            token = await this.getCsrfToken();
            continue;
          }
          throw new MediaWikiApiError(
            "badtoken",
            `${action}: CSRF token rejected after one refresh`,
          );
        }
        throw err;
      }
    }

    throw new MediaWikiApiError(
      "badtoken",
      `${action}: CSRF token rejected after one refresh`,
    );
  }

  /**
   * Execute a multipart write with automatic CSRF token refresh.
   *
   * Identical semantics to {@link executeWrite}, but the body is a FormData
   * produced by `buildForm`. Fetch bodies are single-use, so the factory is
   * invoked for every attempt and again with a fresh token when `badtoken`
   * forces a refresh. `beforeAttempt` runs inside `requestMultipart`'s own
   * loop (see {@link requestMultipart} for retry-policy details).
   */
  async executeMultipartWrite<T>(
    action: string,
    buildForm: (token: string) => FormData,
    buildResult: (data: Record<string, unknown>) => T,
    opts: ApiRequestOptions = {},
  ): Promise<T> {
    await this.login();
    let token = await this.getCsrfToken();

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await this.requestMultipart(() => buildForm(token), opts);
        return buildResult(data);
      } catch (err) {
        if (err instanceof MediaWikiApiError && err.code === "badtoken") {
          if (attempt === 0) {
            this.invalidateCsrfToken();
            token = await this.getCsrfToken();
            continue;
          }
          throw new MediaWikiApiError(
            "badtoken",
            `${action}: CSRF token rejected after one refresh`,
          );
        }
        throw err;
      }
    }

    throw new MediaWikiApiError(
      "badtoken",
      `${action}: CSRF token rejected after one refresh`,
    );
  }

  /**
   * POST multipart/form-data to the Action API.
   *
   * Same hardening as {@link request} (timeout, maxlag, response byte caps),
   * except that HTTP-level failures — 5xx, 429, timeout, and network errors —
   * are NOT retried: an upload is not idempotent, the wiki may have committed
   * the file before the response failed, and a blind retry would create a
   * second revision that bypasses the caller's SHA-1 recheck. Only failures
   * known to occur before mutation are retried: the API-level `maxlag` error
   * here, plus the single `badtoken` refresh in
   * {@link executeMultipartWrite}.
   *
   * `opts.beforeAttempt` is invoked immediately before every network attempt
   * in this loop (the initial attempt and any `maxlag` retry). After a
   * `badtoken`, `executeMultipartWrite` restarts this method with a fresh
   * token, invoking `beforeAttempt` again at the top of the new loop, so
   * conflict guards can never observe stale state.
   *
   * The body comes from `buildForm` on every attempt because fetch bodies are
   * single-use, and the timeout stays armed until the response body has been
   * read so a stalled or trickling response still aborts. A non-2xx response
   * cancels the response body before throwing, so the connection returns to
   * the pool instead of staying occupied. A truncated response is surfaced as
   * `response_too_large` rather than returned, because a partial upload result
   * cannot be trusted.
   */
  async requestMultipart(
    buildForm: () => FormData,
    opts: ApiRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const timeoutMs = opts.timeoutMs ?? this.config.httpTimeoutMs;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRetries = opts.retries ?? 3;
    const policy = opts.policy ?? "mutation";

    const startedAt = Date.now();
    const totalDeadlineMs = Math.min(timeoutMs * 2, 60000);

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (opts.beforeAttempt) {
        await opts.beforeAttempt();
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const form = buildForm();
        form.set("format", "json");
        form.set("maxlag", "5");

        const res = await sessionFetch(this, this.config.apiEndpoint, {
          method: "POST",
          body: form,
          signal: controller.signal,
        });

        // The timer stays armed while the body streams; it is cleared only
        // after the response has been fully read or the request has failed.
        if (!res.ok) {
          // Discard any response body so the connection returns to the pool
          // instead of staying occupied while a failed response trickles in.
          await res.body?.cancel().catch(() => undefined);
          clearTimeout(timer);
          throw new MediaWikiApiError(
            "http_error",
            `HTTP ${res.status}: ${res.statusText}`,
          );
        }

        const result = await this.readJsonResponse(res, maxBytes);
        clearTimeout(timer);

        if (result.truncated) {
          throw new MediaWikiApiError(
            "response_too_large",
            "Multipart response exceeded the configured byte cap",
            { fullSize: result.fullSize },
          );
        }

        if (result.data.error) {
          const err = result.data.error as MediaWikiApiErrorBody;
          // maxlag is known to be rejected before mutation, so it is the
          // only retryable failure under the mutation policy.
          if (
            err.code === "maxlag" &&
            policy !== "none" &&
            attempt < maxRetries
          ) {
            lastError = new MediaWikiApiError(err.code, err.info, err);
            const delayMs = this.computeRetryDelay({
              attempt,
              reason: "maxlag",
              retryAfterHeader: undefined,
              startedAt,
              totalDeadlineMs,
            });
            if (delayMs > 0) {
              clearTimeout(timer);
              await sleep(delayMs);
              continue;
            }
          }
          throw new MediaWikiApiError(err.code, err.info, err);
        }

        return result.data;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;

        if (err instanceof Error && err.name === "AbortError") {
          throw new MediaWikiApiError(
            "timeout",
            `Request timed out after ${timeoutMs}ms`,
          );
        }

        // HTTP-level failures are not retried for uploads — see the doc
        // comment above. Only the `maxlag` branch above may continue.
        throw err;
      }
    }

    throw this.toError(lastError, "Request failed after retries");
  }

  /** Execute an Action API request without authenticating first. */
  async apiRequest(
    params: Record<string, string>,
    opts?: ApiRequestOptions,
  ): Promise<unknown> {
    return (await this.request(params, opts)).data;
  }

  /** Execute an Action API request and return the parsed JSON body. */
  async apiRequestData(
    params: Record<string, string>,
    opts?: ApiRequestOptions,
  ): Promise<Record<string, unknown>> {
    return (await this.request(params, opts)).data;
  }

  /**
   * Read a response body as bytes, enforcing a hard cap while streaming.
   * Aborts the reader and throws `file-too-large` as soon as the cap is
   * crossed, so oversized payloads are never fully buffered. Foundation for
   * file download.
   */
  async readBinaryResponse(
    res: Response,
    maxBytes: number,
  ): Promise<Uint8Array> {
    const announced = Number(res.headers.get("content-length") ?? "0");
    if (announced > maxBytes) {
      // Cancel the stream so the connection returns to the pool instead of
      // staying occupied while the oversized body arrives.
      await res.body?.cancel().catch(() => undefined);
      throw new MediaWikiApiError(
        "file-too-large",
        `Download exceeds the ${maxBytes}-byte limit`,
        { size: announced, maxBytes },
      );
    }

    const reader = res.body?.getReader();
    if (!reader) return new Uint8Array();

    const chunks: Uint8Array[] = [];
    let size = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new MediaWikiApiError(
          "file-too-large",
          `Download exceeds the ${maxBytes}-byte limit`,
          { size, maxBytes },
        );
      }
      chunks.push(value);
    }

    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  /**
   * Whether a URL belongs to the configured wiki origin.
   *
   * Session cookies are attached only to the wiki's own API/upload origin;
   * file bytes served from other origins (CDNs, object storage) are fetched
   * without credentials so bot session cookies can never leak to a third
   * party or an attacker-chosen redirect target.
   */
  isOrigin(urlString: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch {
      return false;
    }
    const wiki = new URL(this.config.url);
    return (
      parsed.protocol === wiki.protocol &&
      parsed.hostname === wiki.hostname &&
      parsed.port === wiki.port
    );
  }

  /**
   * Fetch a URL and read it as binary bytes, with credential safety and the
   * full transfer-cap hardening from {@link readBinaryResponse}.
   *
   * - Only http/https URLs are accepted.
   * - Session cookies are attached ONLY when the request's current origin is
   *   the configured wiki origin (`{@link isOrigin}`).
   * - Redirects are followed manually with a small hop limit, validating
   *   http/https and recalculating cookie eligibility at every hop so an
   *   automatic redirect can never carry a manually attached cookie to
   *   another origin.
   * - Redirects away from the wiki origin drop the cookies; redirects back
   *   re-attach them.
   * - Timeout and per-hop byte caps are enforced; a non-2xx final response is
   *   surfaced as `url-unreachable`.
   *
   * This is the foundation for file downloads; it deliberately does not reuse
   * {@link sessionFetch} (whose cookie jar goes on every URL) and never
   * stores cookies from cross-origin responses.
   */
  async fetchBinaryUrl(
    urlString: string,
    maxBytes: number,
    opts: { timeoutMs?: number; hopLimit?: number } = {},
  ): Promise<Uint8Array> {
    const timeoutMs = opts.timeoutMs ?? this.config.httpTimeoutMs;
    const hopLimit = opts.hopLimit ?? 5;

    let current = new URL(urlString);
    const seenHrefs = new Set<string>();

    for (let hop = 0; hop < hopLimit; hop++) {
      if (current.protocol !== "http:" && current.protocol !== "https:") {
        throw new MediaWikiApiError(
          "url-unreachable",
          "Download URLs must use http or https",
          { url: redactHref(current.href) },
        );
      }

      // Bail out on redirect loops before burning the timeout budget. The
      // key is the full URL, not just the origin, so legitimate same-origin
      // redirects (e.g. wiki short-URL rewrites) are not mistaken for loops.
      const href = current.href;
      if (seenHrefs.has(href)) {
        throw new MediaWikiApiError(
          "url-unreachable",
          "Download URL redirected in a loop",
        );
      }
      seenHrefs.add(href);

      const sameOrigin = this.isOrigin(current.href);
      const headers = new Headers({ "User-Agent": USER_AGENT });
      if (sameOrigin) {
        const cookie = this.jar.header();
        if (cookie) {
          headers.set("Cookie", cookie);
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await fetch(current, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof Error && err.name === "AbortError") {
          throw new MediaWikiApiError(
            "timeout",
            `Download timed out after ${timeoutMs}ms`,
            { url: redactHref(current.href) },
          );
        }
        throw new MediaWikiApiError(
          "url-unreachable",
          `Download failed: ${err instanceof Error ? err.message : String(err)}`,
          { url: redactHref(current.href) },
          { cause: err instanceof Error ? err : undefined },
        );
      }

      const status = res.status;
      const location = res.headers.get("location");

      if (status >= 300 && status < 400 && location) {
        clearTimeout(timer);
        // Consume/cancel the (typically empty) redirect body so the
        // connection returns to the pool.
        await res.body?.cancel().catch(() => undefined);
        current = new URL(location, current);
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        clearTimeout(timer);
        throw new MediaWikiApiError(
          "url-unreachable",
          `Download failed with HTTP ${status}`,
          { url: redactHref(current.href), status },
        );
      }

      // The timer stays armed while the body streams; a timeout mid-body
      // surfaces as an AbortError here and is mapped to the stable timeout
      // code instead of leaking as a raw fetch error. The timer is cleared
      // on BOTH the success and failure paths (finally), so a successful
      // download never retains a timer that could keep a short-lived stdio
      // process alive.
      try {
        return await this.readBinaryResponse(res, maxBytes);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          await res.body?.cancel().catch(() => undefined);
          throw new MediaWikiApiError(
            "timeout",
            `Download timed out after ${timeoutMs}ms`,
            { url: redactHref(current.href) },
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new MediaWikiApiError(
      "url-unreachable",
      "Download redirected too many times",
      { url: redactHref(current.href) },
    );
  }

  /**
   * Traverse a list-style Action API query via `continue` until the API is
   * exhausted or a cap fires. Concats the extracted items from each page and
   * returns them with pagination metadata so callers know whether the result
   * was limited. A truncated response (byte cap) stops the loop with
   * `capped: true`; a hard API/network error propagates to the caller.
   */
  async paginateAll<T>(
    params: Record<string, string>,
    extract: (data: Record<string, unknown>) => T[],
    opts: PaginateOptions = {},
  ): Promise<PaginatedResult<T>> {
    const maxItems = opts.maxItems ?? 500;
    const maxPages = opts.maxPages ?? 20;
    const wallClockMs = opts.wallClockMs ?? 60000;

    // exactOptionalPropertyTypes: build the opts object conditionally.
    const requestOpts: ApiRequestOptions = {};
    if (opts.maxBytes !== undefined) {
      requestOpts.maxBytes = opts.maxBytes;
    }

    const items: T[] = [];
    const currentParams = { ...params };
    const startedAt = Date.now();
    let pagesFetched = 0;
    let capped = false;
    let exhausted = false;

    while (true) {
      if (pagesFetched >= maxPages) {
        capped = true;
        break;
      }
      if (Date.now() - startedAt >= wallClockMs) {
        capped = true;
        break;
      }

      const result = await this.request(currentParams, requestOpts);
      pagesFetched++;

      if (result.truncated === true) {
        capped = true;
        break;
      }

      items.push(...extract(result.data));

      const cont = result.data.continue as Continue | undefined;
      if (!cont || Object.keys(cont).length === 0) {
        exhausted = true;
        break;
      }
      if (items.length >= maxItems) {
        capped = true;
        break;
      }

      for (const [key, value] of Object.entries(cont)) {
        currentParams[key] = String(value);
      }
    }

    const sliced = items.length > maxItems;
    return {
      items: items.slice(0, maxItems),
      pagesFetched,
      exhausted,
      capped: capped || sliced,
    };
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

export function getClient(): MediaWikiClient {
  if (!_client) {
    _client = new MediaWikiClient(getConfig().mediawiki);
  }
  return _client;
}

/**
 * Full-text search via the MediaWiki Action API (list=search).
 *
 * Fetches up to `limit` results, traversing `continue` automatically. The
 * response includes a `pagination` field describing how the traversal ended
 * ({ pagesFetched, exhausted, capped }).
 */
export async function searchPages(
  query: string,
  limit = 10,
  client: MediaWikiClient = getClient(),
): Promise<SearchResponse> {
  const log = getLogger().child({ operation: "searchPages", query, limit });
  log.info("searching pages");

  // If credentials are configured, log in so private wikis can be searched too.
  // Without this, wikis with $wgGroupPermissions['*']['read'] = false return
  // `readapidenied` for anonymous search requests.
  if (getConfig().mediawiki.username && getConfig().mediawiki.password) {
    await client.login();
  }

  // MediaWiki clamps srlimit to 50 for non-bot users; the server is treated as
  // public/multi-tenant, so 50 is the safe per-request page size.
  const pageSize = Math.min(limit, 50);
  let totalHits = 0;

  const result = await client.paginateAll<SearchResult>(
    {
      action: "query",
      list: "search",
      srsearch: query,
      srlimit: String(pageSize),
      srprop: "size|wordcount|timestamp|snippet",
    },
    (data) => {
      const q = data.query as
        | { searchinfo?: { totalhits?: number }; search?: SearchResult[] }
        | undefined;
      totalHits = q?.searchinfo?.totalhits ?? totalHits;
      return q?.search ?? [];
    },
    {
      maxItems: limit,
      maxPages: Math.ceil(limit / pageSize) + 1,
    },
  );

  log.info(
    { totalHits, pagesFetched: result.pagesFetched, capped: result.capped },
    "search completed",
  );

  return {
    query: {
      searchinfo: { totalhits: totalHits },
      search: result.items,
    },
    pagination: {
      pagesFetched: result.pagesFetched,
      exhausted: result.exhausted,
      capped: result.capped,
    },
  };
}

/**
 * Read a page by title via the MediaWiki Action API.
 *
 * Uses `action=parse` to fetch rendered HTML, plus `action=query&prop=revisions`
 * for the raw wikitext. This keeps read-page on the same configurable API path as
 * search-pages and avoids the hardcoded REST API endpoint.
 */
export async function readPage(
  title: string,
  client: MediaWikiClient = getClient(),
): Promise<Page> {
  const log = getLogger().child({ operation: "readPage", title });
  log.info("reading page");
  // If credentials are configured, log in so private wikis can be read too.
  if (getConfig().mediawiki.username && getConfig().mediawiki.password) {
    await client.login();
  }

  // Resolve namespace aliases (e.g. "Project:Foo" → "Development:Foo") so
  // `read-page` honors the wiki's local alias map. Falls back to the
  // original title if the siteinfo query fails.
  const resolvedTitle = await client.resolveNamespace(title);

  const parseData = (await client.apiRequestData({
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
      const revData = (await client.apiRequestData({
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
  client: MediaWikiClient = getClient(),
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "editPage", title });
  log.info("editing page");
  const params: Record<string, string> = {
    action: "edit",
    title,
    text: content,
  };
  if (summary) params.summary = summary;
  if (minor) params.minor = "1";
  if (bot) params.bot = "1";

  const data = await client.executeWrite("edit", params, (d) => d as {
    edit?: {
      result: string;
      pageid?: number;
      title?: string;
      oldrevid?: number;
      newrevid?: number;
      newtimestamp?: string;
      info?: string;
    };
  });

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
 * Preview an edit without modifying the wiki.
 *
 * Resolves namespace aliases, fetches the current page when it exists, and
 * returns a diff summary (added/removed line counts, size delta). This is the
 * dry-run counterpart to `editPage`.
 */
export async function previewEditPage(
  title: string,
  content: string,
  client: MediaWikiClient = getClient(),
): Promise<EditPreview> {
  const log = getLogger().child({ operation: "previewEditPage", title });
  log.info("previewing edit");

  const resolvedTitle = await client.resolveNamespace(title);

  let exists = false;
  let currentContent = "";
  let currentSize = 0;
  let pageId: number | undefined;
  let contentModel: string | undefined;

  const missingCodes = new Set([
    "missingtitle",
    "page_not_found",
    "invalidtitle",
    "nosuchpageid",
  ]);

  try {
    const page = await readPage(resolvedTitle, client);
    exists = page.pageId > 0;
    currentContent = page.wikitext ?? page.content ?? "";
    currentSize = currentContent.length;
    pageId = page.pageId;
    contentModel = page.contentModel;
  } catch (err) {
    if (err instanceof MediaWikiApiError && missingCodes.has(err.code)) {
      exists = false;
    } else {
      throw err;
    }
  }

  const diff = computeLineDiff(currentContent, content);
  const newSize = content.length;

  return {
    dryRun: true,
    title: resolvedTitle,
    exists,
    pageId,
    contentModel,
    currentSize,
    newSize,
    sizeDelta: newSize - currentSize,
    addedLines: diff.added,
    removedLines: diff.removed,
    message: exists
      ? "Dry run — page was NOT edited. Re-call with confirm=true to apply."
      : "Dry run — page will be created. Re-call with confirm=true to create.",
  };
}

/**
 * Options for file-aware deletions and moves.
 */
export interface FileProtectionOptions {
  /**
   * Current SHA-1 of the file from `get-file-info`. REQUIRED for `File:`
   * titles; the check is re-run immediately before every network attempt
   * (see `beforeAttempt`), so a file changed since the preview fails with
   * `conflict` instead of deleting/moving a newer version.
   */
  expectedSha1?: string;
  /**
   * When true, the user acknowledges the delete-preview's usage list before
   * deleting a `File:` title that is embedded by other pages. The
   * unacknowledged in-use check runs inside the per-attempt guard, so it
   * can never go stale during retries. Only used by {@link deletePage}.
   */
  acknowledgeUsage?: boolean;
}

/**
 * Delete a page by title using the Action API (action=delete).
 *
 * For `File:` titles (detected via a `File:`/`Image:` prefix), the deletion
 * removes the file itself. `expectedSha1` is REQUIRED for file titles and is
 * re-checked immediately before every network attempt; deleting an in-use
 * file without `acknowledgeUsage` fails with `conflict` (the usage check also
 * runs inside the per-attempt guard, so a file that becomes used between the
 * preview and the request — or during a maxlag/badtoken retry — is never
 * deleted unacknowledged).
 */
export async function deletePage(
  title: string,
  reason: string,
  opts: FileProtectionOptions = {},
  client: MediaWikiClient = getClient(),
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "deletePage", title });
  log.info("deleting page");

  // A canonical File:/Image: title is a file without any lookup, so the
  // required-guard check fails fast before any network work. Other prefixed
  // titles go through FAIL-CLOSED namespace resolution to discover
  // localized File aliases (Datei:, Fichier:, …); if that lookup fails the
  // deletion is refused instead of treating the title as an ordinary page.
  const isCanonicalFile = /^(file|image):/i.test(title);
  if (isCanonicalFile && opts.expectedSha1 === undefined) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedSha1 is required when deleting a File: title (from get-file-info)",
      { title },
    );
  }

  const canonicalTitle = isCanonicalFile
    ? title
    : await client.resolveNamespaceStrict(title);
  const isFile = isCanonicalFile || /^(file|image):/i.test(canonicalTitle);
  if (isFile && opts.expectedSha1 === undefined) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedSha1 is required when deleting a File: title (from get-file-info)",
      { title: canonicalTitle },
    );
  }

  const guard = async (): Promise<void> => {
    if (!isFile) return;
    const sha1 = opts.expectedSha1 as string;

    if (opts.acknowledgeUsage !== true) {
      // Re-check usage inside the per-attempt guard: a file that becomes
      // used before the first attempt or during a retry must still require
      // acknowledgement.
      const usage = (await client.apiRequestData({
        action: "query",
        list: "imageusage",
        iutitle: canonicalTitle,
        iulimit: "1",
      })) as { query?: { imageusage?: unknown[] } };
      if ((usage.query?.imageusage ?? []).length > 0) {
        throw new MediaWikiApiError(
          "conflict",
          "The file is used by at least one page; re-call with acknowledgeUsage=true to delete it",
          { title: canonicalTitle },
        );
      }
    }

    const data = (await client.apiRequestData({
      action: "query",
      prop: "imageinfo",
      titles: canonicalTitle,
      iiprop: "sha1",
    })) as {
      query?: {
        pages?: Record<string, { imageinfo?: { sha1?: string }[]; missing?: unknown }>;
      };
    };
    const page = Object.values(data.query?.pages ?? {})[0];
    if (!page || page.missing || !page.imageinfo?.[0]?.sha1) {
      throw new MediaWikiApiError(
        "file-not-found",
        `File does not exist: ${canonicalTitle}`,
        { title: canonicalTitle },
      );
    }
    const current = page.imageinfo[0].sha1!;
    if (current !== sha1) {
      throw new MediaWikiApiError(
        "conflict",
        "File changed since the preview; re-fetch get-file-info and retry",
        { title: canonicalTitle, expected: sha1, current },
      );
    }
  };

  const data = await client.executeWrite(
    "delete",
    { action: "delete", title: canonicalTitle, reason },
    (d) => d as {
      delete?: {
        title?: string;
        pageid?: number;
        logid?: number;
      };
    },
    { beforeAttempt: guard },
  );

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
 *
 * For `File:` titles (detected via a `File:`/`Image:` prefix), moving renames
 * the file and requires the `movefile` right. `expectedSha1` is REQUIRED for
 * file titles and is re-checked immediately before every network attempt.
 */
export async function movePage(
  fromTitle: string,
  toTitle: string,
  reason?: string,
  opts: FileProtectionOptions = {},
  client: MediaWikiClient = getClient(),
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "movePage", fromTitle, toTitle });
  log.info("moving page");

  // A canonical File:/Image: source is a file without any lookup, so the
  // required-guard check fails fast before any network work. Other prefixed
  // titles go through FAIL-CLOSED namespace resolution to discover
  // localized File aliases (Datei:, Fichier:, …); if that lookup fails the
  // move is refused instead of treating the title as an ordinary page.
  const isCanonicalFile = /^(file|image):/i.test(fromTitle);
  if (isCanonicalFile && opts.expectedSha1 === undefined) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedSha1 is required when moving a File: title (from get-file-info)",
      { title: fromTitle },
    );
  }

  const canonicalFrom = isCanonicalFile
    ? fromTitle
    : await client.resolveNamespaceStrict(fromTitle);
  // The destination may be localized even when the source is canonical, so
  // resolve it independently; already-canonical or unprefixed titles need no
  // lookup.
  const canonicalTo =
    /^(file|image):/i.test(toTitle) || !toTitle.includes(":")
      ? toTitle
      : await client.resolveNamespaceStrict(toTitle);

  const params: Record<string, string> = {
    action: "move",
    from: canonicalFrom,
    to: canonicalTo,
  };
  if (reason) params.reason = reason;

  const isFile = isCanonicalFile || /^(file|image):/i.test(canonicalFrom);
  if (isFile && opts.expectedSha1 === undefined) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedSha1 is required when moving a File: title (from get-file-info)",
      { title: canonicalFrom },
    );
  }

  const guard = async (): Promise<void> => {
    if (!isFile) return;
    const sha1 = opts.expectedSha1 as string;
    const data = (await client.apiRequestData({
      action: "query",
      prop: "imageinfo",
      titles: canonicalFrom,
      iiprop: "sha1",
    })) as {
      query?: {
        pages?: Record<string, { imageinfo?: { sha1?: string }[]; missing?: unknown }>;
      };
    };
    const page = Object.values(data.query?.pages ?? {})[0];
    if (!page || page.missing || !page.imageinfo?.[0]?.sha1) {
      throw new MediaWikiApiError(
        "file-not-found",
        `File does not exist: ${canonicalFrom}`,
        { title: canonicalFrom },
      );
    }
    const current = page.imageinfo[0].sha1!;
    if (current !== sha1) {
      throw new MediaWikiApiError(
        "conflict",
        "File changed since the preview; re-fetch get-file-info and retry",
        { title: canonicalFrom, expected: sha1, current },
      );
    }
  };

  const data = await client.executeWrite(
    "move",
    params,
    (d) => d as {
      move?: {
        from?: string;
        to?: string;
        reason?: string;
      };
    },
    { beforeAttempt: guard },
  );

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
