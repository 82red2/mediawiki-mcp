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
  const msg = err.message.toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("socket") ||
    msg.includes("network")
  );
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
    })).data as {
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

  private async request(
    params: Record<string, string>,
    opts: ApiRequestOptions = {},
  ): Promise<ApiResult> {
    const timeoutMs = opts.timeoutMs ?? this.config.httpTimeoutMs;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRetries = opts.retries ?? 3;

    // Always include maxlag so the wiki can throttle us politely.
    const body = new URLSearchParams({ ...params, format: "json", maxlag: "5" });
    const startedAt = Date.now();
    const totalDeadlineMs = Math.min(timeoutMs * 2, 60000);

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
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
        clearTimeout(timer);

        if (!res.ok) {
          const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
          if (retryable) {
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

        const { data, truncated, fullSize } = await this.readJsonResponse(
          res,
          maxBytes,
        );

        if (data.error) {
          const err = data.error as MediaWikiApiErrorBody;
          if (err.code === "maxlag") {
            lastError = new MediaWikiApiError(err.code, err.info, err);
            if (attempt < maxRetries) {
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
          if (attempt < maxRetries) {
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
          if (attempt < maxRetries) {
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
   */
  async executeWrite<T>(
    action: string,
    params: Record<string, string>,
    buildResult: (data: Record<string, unknown>) => T,
  ): Promise<T> {
    await this.login();
    let token = await this.getCsrfToken();

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await this.apiRequestData({ ...params, token });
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
   * forces a refresh.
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

    const startedAt = Date.now();
    const totalDeadlineMs = Math.min(timeoutMs * 2, 60000);

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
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
          if (err.code === "maxlag" && attempt < maxRetries) {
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

function getClient(): MediaWikiClient {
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
 * Delete a page by title using the Action API (action=delete).
 */
export async function deletePage(
  title: string,
  reason: string,
  client: MediaWikiClient = getClient(),
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "deletePage", title });
  log.info("deleting page");

  const data = await client.executeWrite(
    "delete",
    { action: "delete", title, reason },
    (d) => d as {
      delete?: {
        title?: string;
        pageid?: number;
        logid?: number;
      };
    },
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
 */
export async function movePage(
  fromTitle: string,
  toTitle: string,
  reason?: string,
  client: MediaWikiClient = getClient(),
): Promise<MutationResponse> {
  const log = getLogger().child({ operation: "movePage", fromTitle, toTitle });
  log.info("moving page");

  const params: Record<string, string> = {
    action: "move",
    from: fromTitle,
    to: toTitle,
  };
  if (reason) params.reason = reason;

  const data = await client.executeWrite("move", params, (d) => d as {
    move?: {
      from?: string;
      to?: string;
      reason?: string;
    };
  });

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
