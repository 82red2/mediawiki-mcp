// src/media.ts — media (file) operations on top of the hardened client.

import { MediaWikiApiError, MediaWikiClient, getClient } from "./mediawiki.js";
import {
  assertUrlAllowed,
  enforceTransferCap,
  readFileWithCap,
  resolveFileFromRoot,
} from "./sourcepolicy.js";
import { getLogger } from "./logger.js";
import type {
  CompleteUploadResult,
  DuplicateFileEntry,
  FileInfoEntry,
  FileListEntry,
  FileUsageEntry,
  PageFileEntry,
  RevertFileResult,
  StashedFileEvidence,
  UploadIntent,
  UploadPreview,
  UploadResult,
  UploadSource,
  UploadWarning,
} from "./types.js";

/** Codes whose imageinfo query means the file does not exist. */
const FILE_MISSING_CODES = new Set([
  "missingtitle",
  "nosuchpageid",
  "invalidtitle",
  "page_not_found",
  "file-missing",
]);

/**
 * Private-wiki support: when credentials are configured, log in before
 * reading. Mirrors the behaviour of `searchPages`/`readPage` so every media
 * read (and fresh-session stash inspection, which the wiki only allows for
 * logged-in users) can serve private wikis. Without this, non-anonymous
 * wikis answer media queries with `readapidenied`/`notloggedin`.
 *
 * The check consults the client's own configuration (which equals the global
 * config for the production singleton), keeping the behaviour deterministic
 * for callers that construct clients directly.
 */
async function ensureLoggedIn(client: MediaWikiClient): Promise<void> {
  if (client.hasCredentials) {
    await client.login();
  }
}

/**
 * Normalize a user-supplied file title into the canonical `File:` form used
 * for metadata, usage, duplicate, upload, revert, delete, move, and download
 * operations.
 *
 * A title without a namespace prefix gains `File:`; the common MediaWiki
 * aliases (`Image`) are rewritten; everything else is passed through and
 * later validated by the wiki.
 */
export function normalizeFileTitle(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "File title must not be empty",
    );
  }
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon);
    if (/^(file|image)$/i.test(prefix)) {
      return `File:${trimmed.slice(colon + 1)}`;
    }
    return trimmed;
  }
  return `File:${trimmed}`;
}

/** Strip the File namespace prefix; used for `filename` API parameters. */
function bareFilename(title: string): string {
  const normalized = normalizeFileTitle(title);
  const colon = normalized.indexOf(":");
  return colon > 0 ? normalized.slice(colon + 1) : normalized;
}

/**
 * Compare two file titles the way the wiki canonicalizes them. MediaWiki
 * normalizes only the initial character of a title (per `$wgCapitalLinks`);
 * later characters remain case-sensitive, so `File:Foo.png` and
 * `File:FOO.png` are DISTINCT files. Namespace prefixes compare
 * case-insensitively, `_` collapses to a space, and leading/trailing
 * whitespace is trimmed. A caller passing `x.png` against a wiki-stored
 * `File:X.png` therefore matches, while a stash/duplicate whose name
 * differs past the first character does not.
 */
function sameFileTitle(a: string, b: string): boolean {
  const norm = (v: string): string => {
    const n = normalizeFileTitle(v).replace(/_/g, " ").trim();
    const colon = n.indexOf(":");
    if (colon > 0) {
      const title = n.slice(colon + 1);
      return `${n.slice(0, colon).toLowerCase()}:${title.charAt(0).toLowerCase()}${title.slice(1)}`;
    }
    return n.charAt(0).toLowerCase() + n.slice(1);
  };
  return norm(a) === norm(b);
}

function fileExists(
  title: string,
  client: MediaWikiClient,
): Promise<{ exists: boolean; info?: FileInfoEntry }> {
  return fetchFileInfo(title, { currentOnly: true }, client).then((info) =>
    info ? { exists: true, info } : { exists: false },
  );
}

/** Extract the newest (current) imageinfo entry for a single file. Runs a
 * lean query (sha1+size) so the per-attempt conflict guards stay cheap. */
async function fetchFileInfo(
  title: string,
  opts: { currentOnly?: boolean; historyLimit?: number },
  client: MediaWikiClient,
): Promise<FileInfoEntry | undefined> {
  await ensureLoggedIn(client);
  const normalized = normalizeFileTitle(title);
  const params: Record<string, string> = {
    action: "query",
    prop: "imageinfo",
    titles: normalized,
    iiprop: "timestamp|url|size|sha1|mime|archivename|canonicaltitle",
  };

  try {
    if (opts.currentOnly) {
      const result = await client.apiRequestData(params);
      const page = firstPage(result);
      return page?.imageinfo?.[0];
    }

    const limit = opts.historyLimit ?? 1;
    params.iilimit = String(Math.min(limit, 500));
    const result = await client.paginateAll<FileInfoEntry>(
      params,
      (data) => firstPage(data)?.imageinfo ?? [],
      { maxItems: limit },
    );
    if (result.items.length === 0) return undefined;
    return result.items[0];
  } catch (err) {
    if (err instanceof MediaWikiApiError && FILE_MISSING_CODES.has(err.code)) {
      return undefined;
    }
    throw err;
  }
}

/**
 * Fetch the raw page record of the first page in a query response, plus a
 * fallback used by the list helpers. Returns undefined when the page is
 * missing or has no usable content object.
 */
function firstPageRecord(
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const pages = (data.query as { pages?: Record<string, Record<string, unknown>> } | undefined)
    ?.pages;
  if (!pages) return undefined;
  return Object.values(pages)[0];
}

function firstPage(
  data: Record<string, unknown>,
): {
  imageinfo?: FileInfoEntry[];
  images?: PageFileEntry[];
  duplicatefiles?: DuplicateFileEntry[];
} | undefined {
  return firstPageRecord(data) as
    | {
        imageinfo?: FileInfoEntry[];
        images?: PageFileEntry[];
        duplicatefiles?: DuplicateFileEntry[];
      }
    | undefined;
}

/**
 * Get current metadata and (optionally) paginated upload history for a file.
 *
 * History is traversed with the same continuation machinery as the other
 * list tools and is bounded by `historyLimit`, so an unexpectedly long
 * history can never silently truncate: the response carries pagination
 * metadata (`pagesFetched`, `exhausted`, `capped`).
 */
export async function getFileInfo(
  title: string,
  opts: {
    historyLimit?: number;
    thumbWidth?: number;
  } = {},
  client: MediaWikiClient = getClient(),
): Promise<{
  title: string;
  exists: boolean;
  current: FileInfoEntry | undefined;
  history: FileInfoEntry[];
  pagination: { pagesFetched: number; exhausted: boolean; capped: boolean };
}> {
  const log = getLogger().child({ operation: "getFileInfo", title });
  log.info("fetching file info");
  await ensureLoggedIn(client);
  const normalized = normalizeFileTitle(title);

  const historyLimit = opts.historyLimit ?? 5;
  const params: Record<string, string> = {
    action: "query",
    prop: "imageinfo",
    titles: normalized,
    iiprop:
      "timestamp|user|size|url|descriptionurl|sha1|mime|comment|archivename|canonicaltitle",
    iilimit: String(Math.min(historyLimit, 500)),
  };
  if (opts.thumbWidth !== undefined) {
    params.iiurlwidth = String(opts.thumbWidth);
  }

  try {
    const result = await client.paginateAll<FileInfoEntry>(
      params,
      (data) => firstPage(data)?.imageinfo ?? [],
      { maxItems: historyLimit },
    );

    if (result.items.length === 0) {
      return {
        title: normalized,
        exists: false,
        current: undefined,
        history: [],
        pagination: { pagesFetched: result.pagesFetched, exhausted: result.exhausted, capped: result.capped },
      };
    }

    const [current, ...older] = result.items;
    log.info(
      {
        pagesFetched: result.pagesFetched,
        capped: result.capped,
        historySize: result.items.length,
      },
      "file info fetched",
    );
    return {
      title: current.canonicaltitle ?? normalized,
      exists: true,
      current,
      history: older,
      pagination: { pagesFetched: result.pagesFetched, exhausted: result.exhausted, capped: result.capped },
    };
  } catch (err) {
    if (err instanceof MediaWikiApiError && FILE_MISSING_CODES.has(err.code)) {
      return {
        title: normalized,
        exists: false,
        current: undefined,
        history: [],
        pagination: { pagesFetched: 1, exhausted: true, capped: false },
      };
    }
    throw err;
  }
}

/**
 * List files in the File namespace (list=allimages).
 *
 * The MediaWiki API bounds which filters combine with which sorts. `prefix`
 * and other name bounds are only valid with `sort=name`, and timestamp
 * bounds only with `sort=timestamp`. Direction values also differ:
 * `ascending`/`descending` for name sorts, `newer`/`older` for timestamp
 * sorts. The server enforces these constraints before any request (see the
 * tool schema) and returns pagination metadata with every response.
 */
export async function listFiles(
  opts: {
    prefix?: string;
    mime?: string;
    sort?: "name" | "timestamp";
    direction?: string;
    limit?: number;
    fromName?: string;
    toName?: string;
    fromTimestamp?: string;
    toTimestamp?: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<{
  files: FileListEntry[];
  pagination: { pagesFetched: number; exhausted: boolean; capped: boolean };
}> {
  const log = getLogger().child({ operation: "listFiles", ...opts });
  log.info("listing files");
  await ensureLoggedIn(client);

  const sort = opts.sort ?? "name";
  const limit = opts.limit ?? 10;
  const params: Record<string, string> = {
    action: "query",
    list: "allimages",
    aisort: sort,
    ailimit: String(Math.min(limit, 500)),
    aiprop: "timestamp|size|sha1|mime|url",
  };

  if (sort === "name") {
    const direction = opts.direction ?? "ascending";
    if (direction !== "ascending" && direction !== "descending") {
      throw new MediaWikiApiError(
        "invalid-input",
        "sort=name requires direction ascending or descending",
      );
    }
    if (opts.fromTimestamp !== undefined || opts.toTimestamp !== undefined) {
      throw new MediaWikiApiError(
        "invalid-input",
        "timestamp bounds (fromTimestamp/toTimestamp) are only valid with sort=timestamp",
      );
    }
    params.aidir = direction;
    if (opts.prefix !== undefined) params.aiprefix = opts.prefix;
    if (opts.fromName !== undefined) params.aifrom = opts.fromName;
    if (opts.toName !== undefined) params.aito = opts.toName;
  } else {
    const direction = opts.direction ?? "newer";
    if (direction !== "newer" && direction !== "older") {
      throw new MediaWikiApiError(
        "invalid-input",
        "sort=timestamp requires direction newer or older",
      );
    }
    params.aidir = direction;
    if (opts.fromTimestamp !== undefined) params.aistart = opts.fromTimestamp;
    if (opts.toTimestamp !== undefined) params.aiend = opts.toTimestamp;
    if (opts.prefix !== undefined) {
      throw new MediaWikiApiError(
        "invalid-input",
        "prefix filtering is only valid with sort=name",
      );
    }
    if (opts.fromName !== undefined || opts.toName !== undefined) {
      throw new MediaWikiApiError(
        "invalid-input",
        "name bounds (fromName/toName) are only valid with sort=name",
      );
    }
  }

  if (opts.mime !== undefined) params.aimime = opts.mime;

  const result = await client.paginateAll<FileListEntry>(
    params,
    (data) => {
      const query = data.query as { allimages?: FileListEntry[] } | undefined;
      return query?.allimages ?? [];
    },
    { maxItems: limit },
  );

  log.info(
    { pagesFetched: result.pagesFetched, capped: result.capped, fileCount: result.items.length },
    "file listing completed",
  );
  return {
    files: result.items,
    pagination: {
      pagesFetched: result.pagesFetched,
      exhausted: result.exhausted,
      capped: result.capped,
    },
  };
}

/** List the files embedded by a page (prop=images). */
export async function listPageFiles(
  pageTitle: string,
  opts: { limit?: number } = {},
  client: MediaWikiClient = getClient(),
): Promise<{
  title: string;
  files: PageFileEntry[];
  pagination: { pagesFetched: number; exhausted: boolean; capped: boolean };
}> {
  const log = getLogger().child({ operation: "listPageFiles", pageTitle });
  log.info("listing page files");
  await ensureLoggedIn(client);
  const limit = opts.limit ?? 10;

  // The input remains an arbitrary page title — only the returned file
  // titles are normalized to the canonical File: form. The page's own
  // canonical title is captured from the first response.
  let canonicalPageTitle: string | undefined;
  const result = await client.paginateAll<PageFileEntry>(
    {
      action: "query",
      prop: "images",
      titles: pageTitle,
      imlimit: String(Math.min(limit, 500)),
    },
    (data) => {
      const record = firstPageRecord(data);
      if (canonicalPageTitle === undefined) {
        const title = record?.title;
        if (typeof title === "string") canonicalPageTitle = title;
      }
      return (record?.images as PageFileEntry[] | undefined) ?? [];
    },
    { maxItems: limit },
  );

  return {
    title: canonicalPageTitle ?? pageTitle,
    files: result.items.map((entry) => ({
      ns: entry.ns,
      title: normalizeFileTitle(entry.title),
    })),
    pagination: {
      pagesFetched: result.pagesFetched,
      exhausted: result.exhausted,
      capped: result.capped,
    },
  };
}

/** List the pages that embed a file (list=imageusage). */
export async function getFileUsage(
  title: string,
  opts: { limit?: number } = {},
  client: MediaWikiClient = getClient(),
): Promise<{
  title: string;
  usage: FileUsageEntry[];
  pagination: { pagesFetched: number; exhausted: boolean; capped: boolean };
}> {
  const log = getLogger().child({ operation: "getFileUsage", title });
  log.info("fetching file usage");
  await ensureLoggedIn(client);
  const normalized = normalizeFileTitle(title);
  const limit = opts.limit ?? 10;

  const result = await client.paginateAll<FileUsageEntry>(
    {
      action: "query",
      list: "imageusage",
      iutitle: normalized,
      iulimit: String(Math.min(limit, 500)),
    },
    (data) => {
      const query = data.query as { imageusage?: FileUsageEntry[] } | undefined;
      return query?.imageusage ?? [];
    },
    { maxItems: limit },
  );

  return {
    title: normalized,
    usage: result.items,
    pagination: {
      pagesFetched: result.pagesFetched,
      exhausted: result.exhausted,
      capped: result.capped,
    },
  };
}

/** List files that are byte-for-byte duplicates of the file (prop=duplicatefiles). */
export async function findDuplicateFiles(
  title: string,
  opts: { limit?: number } = {},
  client: MediaWikiClient = getClient(),
): Promise<{
  title: string;
  duplicates: DuplicateFileEntry[];
  pagination: { pagesFetched: number; exhausted: boolean; capped: boolean };
}> {
  const log = getLogger().child({ operation: "findDuplicateFiles", title });
  log.info("finding duplicate files");
  await ensureLoggedIn(client);
  const normalized = normalizeFileTitle(title);
  const limit = opts.limit ?? 10;

  const result = await client.paginateAll<DuplicateFileEntry>(
    {
      action: "query",
      prop: "duplicatefiles",
      titles: normalized,
      dflimit: String(Math.min(limit, 500)),
    },
    (data) => firstPage(data)?.duplicatefiles ?? [],
    { maxItems: limit },
  );

  // MediaWiki includes the file itself as a duplicate of its own content;
  // exclude the self-reference so the list shows actual other files.
  const duplicates = result.items.filter(
    (entry) => !sameFileTitle(entry.name, normalized),
  );

  return {
    title: normalized,
    duplicates,
    pagination: {
      pagesFetched: result.pagesFetched,
      exhausted: result.exhausted,
      capped: result.capped,
    },
  };
}

// ---------------------------------------------------------------------------
// Uploads.
// ---------------------------------------------------------------------------

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Validate base64 syntax and return its decoded byte count WITHOUT decoding. */
function validateBase64(value: string): number {
  if (value.length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "base64 source must not be empty",
    );
  }
  if (value.length % 4 !== 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "base64 source length must be a multiple of 4",
    );
  }
  if (!BASE64_RE.test(value)) {
    throw new MediaWikiApiError(
      "invalid-input",
      "base64 source contains invalid characters",
    );
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const groupCount = value.length / 4;
  return Math.max(0, groupCount * 3 - padding);
}

/** Resolve a base64 source into bytes after syntax- and cap-validation. */
function decodeBase64Source(value: string, capBytes: number): Uint8Array {
  const size = validateBase64(value);
  enforceTransferCap(size, capBytes);
  const bytes = Buffer.from(value, "base64");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function uploadWarningsList(
  upload: Record<string, unknown>,
): UploadWarning[] {
  const warnings = upload.warnings;
  if (!warnings || typeof warnings !== "object") return [];
  const entries: UploadWarning[] = [];
  for (const [code, value] of Object.entries(warnings as Record<string, unknown>)) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string") {
      entries.push({ code, message: value });
      continue;
    }
    if (Array.isArray(value) && value.length > 0) {
      entries.push({
        code,
        message: value.join(", "),
        details: { items: value },
      });
      continue;
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      // Never echo stash file keys inside warning payloads; the key is only
      // exposed via the required `stashed.fileKey` completion evidence.
      const sanitized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "filekey" || k === "stashfilekey") continue;
        sanitized[k] = v;
      }
      const message = typeof obj.warning === "string" ? obj.warning : code;
      entries.push({ code, ...(message !== undefined ? { message } : {}), details: sanitized });
      continue;
    }
    entries.push({ code });
  }
  return entries;
}

/** Find a stash filekey in the upload response (top-level, or nested inside
 * the `warnings` object as the wiki returns it after stashing a warned
 * upload). */
function fileKeyOf(upload: Record<string, unknown>): string | undefined {
  for (const key of ["filekey", "stashfilekey"]) {
    const direct = upload[key];
    if (typeof direct === "string" && direct.length > 0) return direct;
  }
  const warnings = upload.warnings;
  if (!warnings || typeof warnings !== "object") return undefined;
  for (const value of Object.values(warnings as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const object = value as Record<string, unknown>;
    for (const key of ["filekey", "stashfilekey"]) {
      const nested = object[key];
      if (typeof nested === "string" && nested.length > 0) return nested;
    }
  }
  return undefined;
}

/**
 * Query prop=stashimageinfo and return the evidence needed to complete a
 * stashed upload: SHA-1, size, MIME, and canonical title.
 *
 * The stash output does NOT appear under `query.pages`; it is returned under
 * its own `query.stashimageinfo` key (same entry shape as imageinfo).
 * `notloggedin` is surfaced as `permission-denied`; a missing/expired key is
 * surfaced as `stash-not-found`.
 *
 * `canonicalTitle` is the wiki's generated internal storage title for the
 * stash (for example `File:20260912050441!phpZx2Kyr.png`), not the requested
 * destination. It is returned as informational metadata and is never used to
 * bind the completion to a destination; destination binding comes from
 * `expectedFilename` plus the create/new-version target guard.
 */
export async function getStashedFileInfo(
  fileKey: string,
  client: MediaWikiClient = getClient(),
): Promise<{
  fileKey: string;
  sha1: string;
  size: number;
  mimeType: string;
  /** Canonical File: title recorded by the wiki at stash time. */
  canonicalTitle: string;
}> {
  let data: Record<string, unknown>;
  try {
    await ensureLoggedIn(client);
    data = (await client.apiRequestData({
      action: "query",
      prop: "stashimageinfo",
      siifilekey: fileKey,
      siiprop: "size|sha1|mime|canonicaltitle",
    })) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof MediaWikiApiError && err.code === "stashedfilenotfound") {
      throw new MediaWikiApiError(
        "stash-not-found",
        "The stashed upload no longer exists; it may have expired",
        { fileKey: redactFileKey(fileKey) },
      );
    }
    if (err instanceof MediaWikiApiError && err.code === "notloggedin") {
      throw new MediaWikiApiError(
        "permission-denied",
        "The upload stash is only available to logged-in users",
      );
    }
    throw err;
  }

  const entry = (data.query as { stashimageinfo?: FileInfoEntry[] } | undefined)
    ?.stashimageinfo?.[0];
  if (!entry?.sha1 || entry.size === undefined || !entry.mime) {
    throw new MediaWikiApiError(
      "stash-not-found",
      "The stashed upload no longer exists; it may have expired",
      { fileKey: redactFileKey(fileKey) },
    );
  }

  return {
    fileKey,
    sha1: entry.sha1,
    size: entry.size,
    mimeType: entry.mime,
    canonicalTitle: entry.canonicaltitle ?? "",
  };
}

/** The stash filekey is sensitive; never echo it beyond the response that
 * requires it. */
function redactFileKey(fileKey: string): string {
  return fileKey.length > 8
    ? `${fileKey.slice(0, 4)}…${fileKey.slice(-4)}`
    : "[redacted]";
}

/**
 * Preview an upload without creating anything on the wiki.
 *
 * Validates the source against the configured policies (base64 syntax and
 * transfer cap, rooted path with descriptor verification, allowlisted https
 * URL), checks whether the target file exists, and reports current SHA-1 and
 * size. No file is created, stashed, or uploaded.
 *
 * Note on URL sources: the wiki fetches the URL itself, so file bytes never
 * pass through this server and the local transfer cap cannot constrain the
 * content — it applies only to API request/response bodies.
 */
export async function previewUploadFile(
  opts: {
    filename: string;
    intent: UploadIntent;
    source: UploadSource;
    comment: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<UploadPreview> {
  const policy = client.mediaPolicy;
  const normalized = normalizeFileTitle(opts.filename);
  const log = getLogger().child({ operation: "previewUploadFile", filename: opts.filename, intent: opts.intent, kind: opts.source.kind });
  log.info("previewing upload");

  const preview: UploadPreview = {
    dryRun: true,
    filename: normalized,
    intent: opts.intent,
    exists: false,
    source: { kind: opts.source.kind },
    comment: opts.comment,
    message: "",
  };

  const source = opts.source;

  let handle: import("node:fs/promises").FileHandle | undefined;
  try {
    if (source.kind === "base64") {
      const size = validateBase64(source.value);
      enforceTransferCap(size, policy.maxTransferBytes);
      preview.source.bytes = size;
    } else if (source.kind === "path") {
      const resolved = await resolveFileFromRoot(
        source.value,
        policy.fileRoots,
        policy.maxTransferBytes,
      );
      handle = resolved.handle;
      preview.source.bytes = resolved.size;
      preview.source.path = source.value;
    } else {
      assertUrlAllowed(source.value, policy.uploadUrlHosts);
      preview.source.url = source.value;
    }

    const { exists, info } = await fileExists(normalized, client);
    preview.exists = exists;
    if (exists && info !== undefined) {
      if (info.sha1 !== undefined) preview.currentSha1 = info.sha1;
      if (info.size !== undefined) preview.currentSize = info.size;
    }

    preview.message = exists
      ? "Dry run — the file exists. Re-call with confirm=true and intent=new-version to replace it."
      : "Dry run — file will be created. Re-call with confirm=true and intent=create.";

    log.info({ exists }, "upload preview completed");
    return preview;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}

/** Assert the intent-discriminated description/comment/expectedSha rules. */
function verifyIntentFields(
  intent: UploadIntent,
  hasExpectedCurrentSha1: boolean,
  descriptionText: string | undefined,
): void {
  if (intent === "create") {
    if (hasExpectedCurrentSha1) {
      throw new MediaWikiApiError(
        "invalid-input",
        "expectedCurrentSha1 is only valid for intent=new-version",
      );
    }
  } else if (intent === "new-version") {
    if (!hasExpectedCurrentSha1) {
      throw new MediaWikiApiError(
        "invalid-input",
        "intent=new-version requires expectedCurrentSha1 from the preview",
      );
    }
    if (descriptionText !== undefined && descriptionText.length > 0) {
      throw new MediaWikiApiError(
        "invalid-input",
        "descriptionText is only valid for intent=create",
      );
    }
  }
}

/**
 * Upload a file (action=upload). Requires an explicit intent and a non-empty
 * comment. For `create`, the target must not exist and `descriptionText` is
 * required; for `new-version`, `expectedCurrentSha1` (from the preview) is
 * required and the current SHA-1 is re-checked immediately before every
 * network attempt.
 *
 * Warnings are never ignored: when the wiki returns warnings rather than a
 * success, the upload is not committed. If the wiki stashed the bytes, the
 * response carries the stash evidence (SHA-1, size, MIME, and the wiki's
 * generated internal stash title as informational metadata) so the caller
 * can complete it deliberately via `completeFileUpload`.
 *
 * URL sources are fetched by the wiki itself; the local transfer cap applies
 * to API request/response bodies, not to the URL content.
 */
export async function uploadFile(
  opts: {
    filename: string;
    intent: UploadIntent;
    source: UploadSource;
    comment: string;
    descriptionText?: string;
    expectedCurrentSha1?: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<UploadResult> {
  const policy = client.mediaPolicy;
  const normalized = normalizeFileTitle(opts.filename);
  const log = getLogger().child({ operation: "uploadFile", filename: normalized, intent: opts.intent, kind: opts.source.kind });
  if (!opts.comment || opts.comment.trim().length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "comment is required for uploads",
    );
  }
  const create = opts.intent === "create";
  if (create) {
    if (opts.expectedCurrentSha1 !== undefined) {
      throw new MediaWikiApiError(
        "invalid-input",
        "expectedCurrentSha1 is only valid for intent=new-version",
      );
    }
    if (!opts.descriptionText || opts.descriptionText.trim().length === 0) {
      throw new MediaWikiApiError(
        "invalid-input",
        "descriptionText is required for intent=create",
      );
    }
  } else if (opts.expectedCurrentSha1 === undefined) {
    throw new MediaWikiApiError(
      "invalid-input",
      "intent=new-version requires expectedCurrentSha1 from the preview",
    );
  } else if (opts.descriptionText !== undefined && opts.descriptionText.trim().length > 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "descriptionText is only valid for intent=create",
    );
  }

  const guard = async (): Promise<void> => {
    const { exists, info } = await fileExists(normalized, client);
    if (create) {
      if (exists) {
        throw new MediaWikiApiError(
          "conflict",
          `File already exists; use intent=new-version (current sha1 ${info?.sha1})`,
          { title: normalized },
        );
      }
    } else {
      if (!exists || info?.sha1 === undefined) {
        throw new MediaWikiApiError(
          "conflict",
          "File does not exist; use intent=create",
          { title: normalized },
        );
      }
      if (info.sha1 !== opts.expectedCurrentSha1) {
        throw new MediaWikiApiError(
          "conflict",
          "File changed since the preview; re-fetch get-file-info and retry",
          { title: normalized, expected: opts.expectedCurrentSha1, current: info.sha1 },
        );
      }
    }
  };

  let pendingBytes: Uint8Array | undefined;
  let handle: import("node:fs/promises").FileHandle | undefined;

  try {
    if (opts.source.kind === "base64") {
      pendingBytes = decodeBase64Source(opts.source.value, policy.maxTransferBytes);
      log.info({ bytes: pendingBytes.byteLength }, "base64 source decoded");
    } else if (opts.source.kind === "path") {
      const resolved = await resolveFileFromRoot(
        opts.source.value,
        policy.fileRoots,
        policy.maxTransferBytes,
      );
      handle = resolved.handle;
      pendingBytes = await readFileWithCap(handle, policy.maxTransferBytes);
      log.info({ bytes: pendingBytes.byteLength }, "path source read");
    } else {
      assertUrlAllowed(opts.source.value, policy.uploadUrlHosts);
      log.info("url source accepted for wiki-side fetch");
    }

    const buildForm = (token: string): FormData => {
      const form = new FormData();
      form.set("action", "upload");
      form.set("filename", bareFilename(normalized));
      form.set("comment", opts.comment);
      if (create && opts.descriptionText !== undefined) {
        form.set("text", opts.descriptionText);
      }
      form.set("token", token);
      if (opts.source.kind === "url") {
        // The wiki fetches the bytes itself; the allowlist was enforced above.
        form.set("url", opts.source.value);
      } else {
        const bytes = pendingBytes;
        if (bytes === undefined) {
          throw new MediaWikiApiError(
            "internal",
            "Upload source resolved without bytes",
          );
        }
        form.set(
          "file",
          new Blob([bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ) as ArrayBuffer], {
            type: "application/octet-stream",
          }),
          bareFilename(normalized),
        );
      }
      return form;
    };

    const data = (await client.executeMultipartWrite(
      "upload",
      buildForm,
      (d) => d as { upload?: Record<string, unknown> },
      { beforeAttempt: guard },
    )) as { upload?: Record<string, unknown> };

    const upload = data.upload ?? {};
    const result = upload.result;

    if (result === "Success") {
      log.info("upload committed");
      const info = (await client.apiRequestData({
        action: "query",
        prop: "imageinfo",
        titles: normalized,
        iiprop: "sha1|url",
      }).then((r) => firstPage(r as Record<string, unknown>)?.imageinfo?.[0]).catch(() => undefined));
      return {
        success: true,
        filename: normalized,
        pageId: typeof upload.pageid === "number" ? upload.pageid : undefined,
        newSha1: info?.sha1,
      };
    }

    if (result === "Warning") {
      const warnings = uploadWarningsList(upload);
      let stashed: StashedFileEvidence | undefined;
      const fileKey = fileKeyOf(upload);
      if (fileKey !== undefined && fileKey.length > 0) {
        try {
          stashed = await getStashedFileInfo(fileKey, client);
        } catch (err) {
          log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "could not resolve stashed upload evidence",
          );
        }
      }
      log.warn({ warningCount: warnings.length, stashed: stashed !== undefined }, "upload warned; not committed");
      return {
        success: false,
        filename: normalized,
        ...(warnings.length > 0 ? { warning: warnings[0] } : {}),
        ...(stashed !== undefined ? { stashed } : {}),
        ...(warnings.length > 1
          ? { additionalWarnings: warnings.slice(1) }
          : {}),
      };
    }

    throw new MediaWikiApiError(
      "upload-failed",
      typeof upload.info === "string" ? upload.info : `Upload failed with result ${String(result)}`,
    );
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
      handle = undefined;
    }
  }
}

/**
 * Re-read the stash and compare it against the caller-supplied evidence
 * (SHA-1, size, MIME). Throws `conflict` on any mismatch. Shared by
 * `completeFileUpload` and its dry-run preview so both perform exactly the
 * same advertised checks.
 *
 * The stash's `canonicalTitle` is deliberately NOT compared against the
 * requested destination: MediaWiki stores warned uploads under a generated
 * internal title (e.g. `File:20260912050441!phpZx2Kyr.png`), so requiring it
 * to equal the destination would reject every valid warning stash. The
 * destination is bound instead by `expectedFilename` plus the
 * create/new-version target guard, while this function binds the bytes.
 */
async function verifyStashEvidence(
  fileKey: string,
  expected: {
    expectedStashSha1: string;
    expectedSize: number;
    expectedMimeType: string;
  },
  normalized: string,
  client: MediaWikiClient,
): Promise<{ sha1: string; size: number; mimeType: string; canonicalTitle: string }> {
  const stashed = await getStashedFileInfo(fileKey, client);
  const mismatches: string[] = [];
  if (stashed.sha1 !== expected.expectedStashSha1) {
    mismatches.push("sha1");
  }
  if (stashed.size !== expected.expectedSize) {
    mismatches.push("size");
  }
  if (stashed.mimeType.toLowerCase() !== expected.expectedMimeType.toLowerCase()) {
    mismatches.push("mime");
  }
  if (mismatches.length > 0) {
    throw new MediaWikiApiError(
      "conflict",
      `Stashed upload evidence does not match the expected values (${mismatches.join(", ")})`,
      { title: normalized },
    );
  }
  return stashed;
}

/** The create/new-version target guard for completion, shared by the write
 * and its dry-run preview. */
function makeCompletionGuard(
  opts: {
    filename: string;
    intent: UploadIntent;
    expectedCurrentSha1?: string;
  },
  normalized: string,
  client: MediaWikiClient,
): () => Promise<void> {
  const create = opts.intent === "create";
  return async (): Promise<void> => {
    const { exists, info } = await fileExists(normalized, client);
    if (create) {
      if (exists) {
        throw new MediaWikiApiError(
          "conflict",
          "File was created meanwhile; re-run upload-file for a fresh preview",
          { title: normalized },
        );
      }
    } else {
      if (!exists || info?.sha1 === undefined) {
        throw new MediaWikiApiError(
          "conflict",
          "File does not exist; use intent=create",
          { title: normalized },
        );
      }
      if (info.sha1 !== opts.expectedCurrentSha1) {
        throw new MediaWikiApiError(
          "conflict",
          "File changed since the upload; re-fetch get-file-info and retry",
          { title: normalized, expected: opts.expectedCurrentSha1, current: info.sha1 },
        );
      }
    }
  };
}

/**
 * Dry-run preview of {@link completeFileUpload}: performs the same stash
 * re-read, evidence comparison, and create/new-version target guard as the
 * completed operation, but never sends the completion request. Returns
 * `wouldComplete: false` until the evidence matches and the target guard
 * passes, so a preview can never claim a completion that confirmation would
 * reject.
 */
export async function previewCompleteFileUpload(
  opts: {
    fileKey: string;
    filename: string;
    intent: UploadIntent;
    acknowledgedWarnings: string[];
    expectedStashSha1: string;
    expectedSize: number;
    expectedMimeType: string;
    expectedFilename: string;
    expectedCurrentSha1?: string;
    descriptionText?: string;
    comment: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<{
  dryRun: true;
  wouldComplete: false;
  filename: string;
  intent: UploadIntent;
  acknowledgedWarnings: string[];
  stash: { sha1: string; size: number; mimeType: string; canonicalTitle: string };
  message: string;
}> {
  const normalized = normalizeFileTitle(opts.filename);
  if (!opts.comment || opts.comment.trim().length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "comment is required for upload completion",
    );
  }
  if (opts.acknowledgedWarnings.length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "acknowledgedWarnings must name at least one warning code (caller attestation)",
    );
  }
  const unique = [...new Set(opts.acknowledgedWarnings.map((w) => w.trim()))];
  if (unique.length !== opts.acknowledgedWarnings.length) {
    throw new MediaWikiApiError(
      "invalid-input",
      "acknowledgedWarnings must be a unique list of warning codes",
    );
  }
  if (
    opts.expectedStashSha1 === undefined ||
    opts.expectedSize === undefined ||
    opts.expectedMimeType === undefined ||
    opts.expectedFilename === undefined
  ) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedStashSha1, expectedSize, expectedMimeType, and expectedFilename are required for completion",
      { title: normalized },
    );
  }
  verifyIntentFields(opts.intent, opts.expectedCurrentSha1 !== undefined, opts.descriptionText);
  const create = opts.intent === "create";
  if (create && (!opts.descriptionText || opts.descriptionText.trim().length === 0)) {
    throw new MediaWikiApiError(
      "invalid-input",
      "descriptionText is required for intent=create",
    );
  }
  if (!sameFileTitle(opts.expectedFilename, normalized)) {
    throw new MediaWikiApiError(
      "conflict",
      "expectedFilename does not match filename; the stash belongs to a different upload",
      { title: normalized },
    );
  }

  const stash = await verifyStashEvidence(
    opts.fileKey,
    {
      expectedStashSha1: opts.expectedStashSha1,
      expectedSize: opts.expectedSize,
      expectedMimeType: opts.expectedMimeType,
    },
    normalized,
    client,
  );
  // The target guard runs once here (not per attempt — there is no attempt
  // in a dry run).
  await makeCompletionGuard(opts, normalized, client)();

  return {
    dryRun: true,
    wouldComplete: false,
    filename: normalized,
    intent: opts.intent,
    acknowledgedWarnings: opts.acknowledgedWarnings,
    stash: {
      sha1: stash.sha1,
      size: stash.size,
      mimeType: stash.mimeType,
      canonicalTitle: stash.canonicalTitle,
    },
    message:
      "Dry run — stashed upload was NOT completed. Evidence and target guard verified; re-call with confirm=true to complete.",
  };
}

/**
 * Complete a stashed upload whose bytes were accepted or warned earlier.
 *
 * The server is stateless: every expected value must come from the caller,
 * typically derived from the evidence returned by `upload-file`. The stash is
 * re-read (prop=stashimageinfo) and compared against the expected SHA-1,
 * size, and MIME type — any mismatch fails with `conflict`. The wiki's
 * generated internal `canonicaltitle` is informational only and never binds
 * the destination; destination binding comes from `expectedFilename` plus the
 * create/new-version target guard. `acknowledgedWarnings` is a caller
 * attestation that the earlier warning codes were reviewed; the stateless
 * server cannot independently verify it against the original warning set.
 *
 * The intent contract is the same as `upload-file`: `create` asserts the
 * target stays absent before every attempt; `new-version` requires
 * `expectedCurrentSha1` and asserts it still matches. Completion uses
 * `filekey` plus `ignorewarnings=1`.
 */
export async function completeFileUpload(
  opts: {
    fileKey: string;
    filename: string;
    intent: UploadIntent;
    comment: string;
    acknowledgedWarnings: string[];
    expectedStashSha1: string;
    expectedSize: number;
    expectedMimeType: string;
    expectedFilename: string;
    expectedCurrentSha1?: string;
    descriptionText?: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<CompleteUploadResult> {
  const normalized = normalizeFileTitle(opts.filename);
  const log = getLogger().child({ operation: "completeFileUpload", filename: normalized, intent: opts.intent });
  if (!opts.comment || opts.comment.trim().length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "comment is required for upload completion",
    );
  }
  if (opts.acknowledgedWarnings.length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "acknowledgedWarnings must name at least one warning code (caller attestation)",
    );
  }
  const unique = [...new Set(opts.acknowledgedWarnings.map((w) => w.trim()))];
  if (unique.length !== opts.acknowledgedWarnings.length) {
    throw new MediaWikiApiError(
      "invalid-input",
      "acknowledgedWarnings must be a unique list of warning codes",
    );
  }

  // Defensive runtime guard for non-TypeScript callers: completing with
  // ignorewarnings=1 while skipping the evidence comparison would let the
  // caller commit a stash they never saw or that belongs to another upload.
  if (
    opts.expectedStashSha1 === undefined ||
    opts.expectedSize === undefined ||
    opts.expectedMimeType === undefined ||
    opts.expectedFilename === undefined
  ) {
    throw new MediaWikiApiError(
      "missing-required-field",
      "expectedStashSha1, expectedSize, expectedMimeType, and expectedFilename are required for completion",
      { title: normalized },
    );
  }

  verifyIntentFields(opts.intent, opts.expectedCurrentSha1 !== undefined, opts.descriptionText);

  const create = opts.intent === "create";
  if (create && (!opts.descriptionText || opts.descriptionText.trim().length === 0)) {
    throw new MediaWikiApiError(
      "invalid-input",
      "descriptionText is required for intent=create",
    );
  }

  // Bind the completion to the evidence record: the stash records no
  // committed title of its own, so a stashed `filename` from a different
  // upload must be rejected up front.
  if (!sameFileTitle(opts.expectedFilename, normalized)) {
    throw new MediaWikiApiError(
      "conflict",
      "expectedFilename does not match filename; the stash belongs to a different upload",
      { title: normalized },
    );
  }

  // Re-read the stash and compare it against the expected evidence (SHA-1,
  // size, MIME).
  await verifyStashEvidence(
    opts.fileKey,
    {
      expectedStashSha1: opts.expectedStashSha1,
      expectedSize: opts.expectedSize,
      expectedMimeType: opts.expectedMimeType,
    },
    normalized,
    client,
  );
  const guard = makeCompletionGuard(opts, normalized, client);

  const buildForm = (token: string): FormData => {
    const form = new FormData();
    form.set("action", "upload");
    form.set("filename", bareFilename(normalized));
    form.set("comment", opts.comment);
    form.set("filekey", opts.fileKey);
    form.set("ignorewarnings", "1");
    if (create && opts.descriptionText !== undefined) {
      form.set("text", opts.descriptionText);
    }
    form.set("token", token);
    return form;
  };

  const data = (await client.executeMultipartWrite(
    "upload",
    buildForm,
    (d) => d as { upload?: Record<string, unknown> },
    { beforeAttempt: guard },
  )) as { upload?: Record<string, unknown> };

  const upload = data.upload ?? {};
  if (upload.result !== "Success") {
    const warnings = uploadWarningsList(upload);
    throw new MediaWikiApiError(
      "upload-failed",
      typeof upload.info === "string"
        ? upload.info
        : `Upload completion failed (${warnings.map((w) => w.code).join(", ") || "unknown reason"})`,
    );
  }

  log.info("stashed upload completed");
  const info = await client
    .apiRequestData({
      action: "query",
      prop: "imageinfo",
      titles: normalized,
      iiprop: "sha1|url",
    })
    .then((r) => firstPage(r)?.imageinfo?.[0])
    .catch(() => undefined);

  return {
    success: true,
    filename: normalized,
    pageId: typeof upload.pageid === "number" ? upload.pageid : undefined,
    newRevisionId: typeof upload.newrevid === "number" ? upload.newrevid : undefined,
    newSha1: info?.sha1,
  };
}

/**
 * Revert a file to one of its archived versions (action=filerevert).
 *
 * `archiveName` comes from the file history (get-file-info). The current
 * SHA-1 from the preview is re-checked immediately before every network
 * attempt.
 */
export async function revertFile(
  opts: {
    filename: string;
    archiveName: string;
    comment: string;
    expectedCurrentSha1?: string;
  },
  client: MediaWikiClient = getClient(),
): Promise<RevertFileResult> {
  const normalized = normalizeFileTitle(opts.filename);
  const log = getLogger().child({ operation: "revertFile", filename: normalized, archiveName: opts.archiveName });
  if (!opts.comment || opts.comment.trim().length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "comment is required for revert",
    );
  }
  if (!opts.archiveName || opts.archiveName.trim().length === 0) {
    throw new MediaWikiApiError(
      "invalid-input",
      "archiveName is required for revert",
    );
  }
  if (opts.expectedCurrentSha1 === undefined) {
    throw new MediaWikiApiError(
      "invalid-input",
      "expectedCurrentSha1 is required for revert",
    );
  }

  const guard = async (): Promise<void> => {
    const { exists, info } = await fileExists(normalized, client);
    if (!exists || info?.sha1 === undefined) {
      throw new MediaWikiApiError(
        "conflict",
        "File does not exist",
        { title: normalized },
      );
    }
    if (info.sha1 !== opts.expectedCurrentSha1) {
      throw new MediaWikiApiError(
        "conflict",
        "File changed since the preview; re-fetch get-file-info and retry",
        { title: normalized, expected: opts.expectedCurrentSha1, current: info.sha1 },
      );
    }
  };

  const data = (await client.executeWrite(
    "filerevert",
    {
      action: "filerevert",
      filename: bareFilename(normalized),
      archivename: opts.archiveName,
      comment: opts.comment,
    },
    (d) => d as { filerevert?: { filename?: string; newrevid?: number } },
    { beforeAttempt: guard },
  )) as { filerevert?: { filename?: string; newrevid?: number } };

  const revert = data.filerevert;
  if (!revert) {
    throw new MediaWikiApiError(
      "upload-failed",
      "Revert response missing filerevert object",
    );
  }

  log.info({ filename: revert.filename }, "file reverted");
  return {
    success: true,
    filename: normalizeFileTitle(revert.filename ?? opts.filename),
    newRevisionId: revert.newrevid,
    archiveName: opts.archiveName,
    message: `Reverted to archived version ${opts.archiveName}`,
  };
}

/**
 * Download the current or an archived version of a file.
 *
 * Credential-safe: session cookies are attached only when the file URL's
 * origin is the configured wiki origin (CDN/object-storage origins are
 * fetched without credentials), redirects are followed manually with a hop
 * limit, and the transfer cap is enforced while streaming.
 */
export async function downloadFile(
  title: string,
  opts: { archiveName?: string } = {},
  client: MediaWikiClient = getClient(),
): Promise<{
  title: string;
  archiveName?: string;
  mimeType: string;
  size: number;
  bytes: Uint8Array;
}> {
  const normalized = normalizeFileTitle(title);
  const log = getLogger().child({ operation: "downloadFile", title: normalized });
  log.info("downloading file");

  const policy = client.mediaPolicy;
  // Traverse the FULL supported history window (500 entries — the largest
  // iilimit and the schema cap for get-file-info history) so any archiveName
  // a caller could legitimately have obtained from get-file-info resolves
  // here; an archive the window cannot cover is reported as not found rather
  // than silently downloading a different version.
  const info = await getFileInfo(normalized, { historyLimit: 500 }, client);
  if (!info.exists) {
    throw new MediaWikiApiError(
      "file-not-found",
      `File does not exist: ${normalized}`,
      { title: normalized },
    );
  }

  let entry: FileInfoEntry | undefined;
  let archiveName: string | undefined;
  if (opts.archiveName !== undefined) {
    archiveName = opts.archiveName;
    // Select ONLY the exact archived version. No SHA-based or other fallback:
    // the response labels the bytes with the requested archive name, so
    // downloading anything else would silently return the wrong version.
    entry = info.history.find((h) => h.archivename === archiveName);
    if (entry === undefined) {
      // The archive window is capped by historyLimit; a name that is not
      // inside the window is reported as not found rather than silently
      // downloading a different version.
      throw new MediaWikiApiError(
        "file-not-found",
        `Archived version not found within the fetched history window: ${archiveName}`,
        {
          title: normalized,
          archiveName,
          hint: "increase historyLimit on get-file-info to include the version",
        },
      );
    }
  } else {
    entry = info.current ?? info.history[0];
  }
  if (entry === undefined) {
    throw new MediaWikiApiError(
      "file-not-found",
      `File has no downloadable version: ${normalized}`,
      { title: normalized },
    );
  }

  const url = entry.url;
  if (!url) {
    throw new MediaWikiApiError(
      "url-unreachable",
      "The wiki did not provide a download URL for this version",
      { title: normalized },
    );
  }

  const bytes = await client.fetchBinaryUrl(url, policy.maxTransferBytes, {
    timeoutMs: policy.httpTimeoutMs,
  });

  log.info({ size: bytes.byteLength }, "file downloaded");
  return {
    title: entry.canonicaltitle ?? normalized,
    ...(archiveName !== undefined ? { archiveName } : {}),
    mimeType: entry.mime ?? "application/octet-stream",
    size: bytes.byteLength,
    bytes,
  };
}
