// src/sourcepolicy.ts — validation of file upload/download sources.

import { constants, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { MediaWikiApiError } from "./mediawiki.js";

/** Open flags: read-only, refuse a symlink as the final component, do not
 * block on FIFOs/devices (Linux/POSIX; harmless on regular files). */
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

let openFile = open;
/** Test-only seam: redirect the path open (e.g. to simulate an
 * intermediate-directory swap between validation and open). */
export function __setOpenFile(fn: typeof open): void {
  openFile = fn;
}

/** A validated local file usable as an upload source. */
export interface ResolvedFileSource {
  /**
   * The file that was validated. The handle pins the open inode, so the
   * bytes it reads are exactly the bytes that were checked against the
   * containment and transfer-cap rules — a path swap after validation
   * cannot redirect the upload. The caller MUST close this handle after
   * consuming it (e.g. via `readFileWithCap` / `handle.createReadStream()`),
   * typically in a try/finally.
   */
  handle: FileHandle;
  /**
   * Canonical path of the opened inode, resolved from the file descriptor at
   * validation time (via `/proc/self/fd/<fd>`, Linux). It stays correct even
   * if the file is moved or replaced after validation.
   */
  path: string;
  /** Size of the file in bytes, verified against the transfer cap at open
   * time. The reader must still enforce the cap while reading, because
   * contents can grow after this check (see {@link readFileWithCap}). */
  size: number;
}

/**
 * Reject a declared byte count that exceeds the configured transfer cap.
 * Called before decoding base64, reading a file, building a multipart body,
 * or downloading, so oversized payloads never reach the wire or memory.
 */
export function enforceTransferCap(bytes: number, capBytes: number): void {
  if (bytes > capBytes) {
    throw new MediaWikiApiError(
      "file-too-large",
      `Transfer exceeds the configured ${capBytes}-byte cap`,
      { size: bytes, maxBytes: capBytes },
    );
  }
}

/** Resolve the path of an open file descriptor (Linux `/proc/self/fd`). */
function fdPath(fd: number): string | undefined {
  try {
    return realpathSync(`/proc/self/fd/${fd}`) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a caller-supplied local path against the configured roots and
 * return the validated file, opened and verified during validation.
 *
 * The check and the use are the same object: the file is opened with
 * `O_NOFOLLOW` on the final component, the open descriptor's actual target
 * is re-verified for containment (`/proc/self/fd/<fd>` on Linux — fail-closed
 * elsewhere), and its type and size are validated with `fstat` on that
 * handle. The handle itself is returned for the upload to consume.
 *
 * This defends against every component of the path being swapped after
 * validation: the descriptor is verified after open, so a redirection by an
 * attacker-controlled intermediate directory (which `O_NOFOLLOW` alone
 * cannot see) is caught; an unverifiable descriptor platform fails closed
 * rather than trusting the pre-open parent check; a replaced final file
 * cannot matter because the upload reads the pinned inode; and `O_NONBLOCK`
 * prevents a swapped-in FIFO from blocking the open.
 *
 * Containment is decided on canonical real paths: every parent component is
 * resolved with `realpath` and must land inside a configured root, so
 * intermediate symlinks inside the root are allowed while escapes and
 * prefix tricks are not. The final component must not be a symlink
 * (`O_NOFOLLOW`) and must be a regular file (FIFOs, sockets, devices, and
 * directories are rejected without blocking).
 *
 * Linux-only: the post-open containment check resolves the descriptor via
 * `/proc/self/fd/<fd>`, so path uploads are explicitly rejected on other
 * platforms (fail-fast, before any filesystem access).
 *
 * The size check is advisory for readers: contents can grow after `fstat`,
 * so consumers must read through {@link readFileWithCap} (or otherwise
 * enforce the cap while streaming). The handle is closed before throwing on
 * any rejection.
 */
export async function resolveFileFromRoot(
  requestedPath: string,
  roots: string[],
  maxBytes: number,
): Promise<ResolvedFileSource> {
  if (roots.length === 0) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Path uploads are disabled: no file roots are configured",
    );
  }

  // Descriptor verification below relies on /proc/self/fd/<fd> (Linux).
  // Reject other platforms up front and document the restriction instead of
  // failing closed later with a confusing error.
  if (process.platform !== "linux") {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Path uploads are only supported on Linux (descriptor verification requires /proc/self/fd)",
    );
  }

  if (!path.isAbsolute(requestedPath)) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Upload source path must be absolute and inside a configured root",
    );
  }

  const requested = path.normalize(requestedPath);
  const base = path.basename(requested);
  if (base === "." || base === ".." || base.length === 0) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      `Upload source must name a file, not a directory: ${requestedPath}`,
      { path: requestedPath },
    );
  }

  const rootRealPaths: string[] = [];
  for (const root of roots) {
    try {
      rootRealPaths.push(await realpath(root));
    } catch (err) {
      throw new MediaWikiApiError(
        "source-not-allowed",
        `Configured file root does not exist or is inaccessible: ${root}`,
        { root },
        { cause: err instanceof Error ? err : undefined },
      );
    }
  }

  let parentReal: string;
  try {
    parentReal = await realpath(path.dirname(requested));
  } catch (err) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      `Upload source does not exist or is not accessible: ${requestedPath}`,
      { path: requestedPath },
      { cause: err instanceof Error ? err : undefined },
    );
  }

  const inside = rootRealPaths.some((rootReal) => {
    const rootWithSep = rootReal.endsWith(path.sep)
      ? rootReal
      : rootReal + path.sep;
    return parentReal === rootReal || parentReal.startsWith(rootWithSep);
  });

  if (!inside) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      `Upload source escapes the configured roots: ${requestedPath}`,
      { path: requestedPath },
    );
  }

  // Parent is canonical and contains no unvalidated components; the only
  // remaining risk is the final component, which O_NOFOLLOW neutralises.
  const openTarget = path.join(parentReal, base);

  let handle: FileHandle | undefined;
  try {
    handle = await openFile(openTarget, OPEN_FLAGS);
    const fd = handle.fd;
    const st = await handle.stat();

    if (!st.isFile()) {
      await handle.close();
      handle = undefined;
      throw new MediaWikiApiError(
        "source-not-allowed",
        `Upload source is not a regular file: ${requestedPath}`,
        { path: requestedPath },
      );
    }

    // Re-verify containment from the descriptor itself. O_NOFOLLOW only
    // protected the final component; an intermediate directory swapped for
    // a symlink between the parent realpath and this open would otherwise
    // redirect the file outside the root. If the descriptor's target cannot
    // be resolved, fail closed rather than trust the pre-open check.
    const fdResolved = fdPath(fd);
    if (fdResolved === undefined) {
      throw new MediaWikiApiError(
        "source-not-allowed",
        "The opened file descriptor could not be verified; refusing upload",
        { path: requestedPath },
      );
    }

    const fdInside = rootRealPaths.some((rootReal) => {
      const rootWithSep = rootReal.endsWith(path.sep)
        ? rootReal
        : rootReal + path.sep;
      return fdResolved === rootReal || fdResolved.startsWith(rootWithSep);
    });
    if (!fdInside) {
      await handle.close();
      handle = undefined;
      throw new MediaWikiApiError(
        "source-not-allowed",
        `Upload source escaped the configured roots after open: ${requestedPath}`,
        { path: requestedPath },
      );
    }

    // Enforce the cap against the open file's size. This is advisory for the
    // eventual reader: contents can grow after this check, so readers must
    // also enforce the cap while streaming (see readFileWithCap).
    enforceTransferCap(st.size, maxBytes);

    return { handle, path: fdResolved, size: st.size };
  } catch (err) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (err instanceof MediaWikiApiError) {
      throw err;
    }
    const isSymlink =
      err instanceof Error && "code" in err && err.code === "ELOOP";
    throw new MediaWikiApiError(
      "source-not-allowed",
      isSymlink
        ? `Upload source must not be a symlink: ${requestedPath}`
        : `Upload source cannot be opened for reading: ${requestedPath}`,
      { path: requestedPath },
      { cause: err instanceof Error ? err : undefined },
    );
  }
}

/**
 * Read a previously validated file handle, enforcing the transfer cap while
 * streaming.
 *
 * The size recorded at validation time can go stale — a file can grow after
 * `fstat` — so this reader aborts (and throws `file-too-large`) as soon as
 * the cap is crossed instead of buffering the whole payload. It accumulates
 * the capped chunks in one forward pass and concatenates them, so a file
 * that shrinks between reads cannot cause an endless re-read loop (the
 * chunks are collected while they are read, never re-read). Use this for
 * any full-file consumption of a {@link ResolvedFileSource}.
 */
export async function readFileWithCap(
  handle: FileHandle,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (let position = 0; ; ) {
    const buffer = new Uint8Array(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;

    chunks.push(buffer.subarray(0, bytesRead));
    size += bytesRead;
    if (size > maxBytes) {
      // The cap is advisory at open time, so it is enforced here while
      // streaming: no over-cap payload is ever buffered or sent, and the
      // caller fails without staging anything (the handle is O_RDONLY and
      // is simply closed, so nothing can be re-read afterwards).
      throw new MediaWikiApiError(
        "file-too-large",
        `Transfer exceeds the configured ${maxBytes}-byte cap`,
        { size, maxBytes },
      );
    }
    position += bytesRead;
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
 * Assert that a URL is an allowed upload-from-URL source.
 *
 * Only exact allowlisted HTTPS hostnames are accepted. Missing allowlist
 * entries disable URL uploads entirely; any deviation (http, IP address,
 * userinfo, non-default port, different hostname) is refused. Credentials
 * in the URL are redacted from error payloads, and malformed URLs are
 * rejected without echoing any part of the input, so secrets in malformed
 * strings can never leak into an error response.
 */
export function assertUrlAllowed(urlString: string, hostnames: string[]): void {
  if (hostnames.length === 0) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "URL uploads are disabled: no hostnames are allowlisted",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    // Never echo the malformed input: it may contain userinfo that failed
    // to parse. The error message and payload carry only the fixed text.
    throw new MediaWikiApiError(
      "invalid-input",
      "Upload source URL is malformed",
    );
  }

  if (parsed.protocol !== "https:") {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Upload source URLs must use https",
      { url: redactUrl(urlString) },
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Upload source URLs must not contain userinfo",
      { url: redactUrl(urlString) },
    );
  }

  if (isIP(parsed.hostname) !== 0) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Upload source URLs must use hostnames, not IP addresses",
      { hostname: parsed.hostname },
    );
  }

  const port = parsed.port === "" ? (parsed.protocol === "https:" ? "443" : "") : parsed.port;
  if (port !== "443") {
    throw new MediaWikiApiError(
      "source-not-allowed",
      "Upload source URLs must use the default https port",
      { url: redactUrl(urlString) },
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostnames.includes(hostname)) {
    throw new MediaWikiApiError(
      "source-not-allowed",
      `Upload source host is not allowlisted: ${hostname}`,
      { hostname },
    );
  }
}

/**
 * Strip any credentials from a URL before it appears in an error payload.
 * Only called with inputs that already parsed successfully, so the fallback
 * is defensive and echoes nothing.
 */
function redactUrl(urlString: string): string {
  try {
    const parsed = new URL(urlString);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "[malformed URL]";
  }
}
