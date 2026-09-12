import { describe, it, expect } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { MediaWikiApiError, MediaWikiClient } from "./mediawiki.js";
import {
  completeFileUpload,
  downloadFile,
  findDuplicateFiles,
  getFileInfo,
  getFileUsage,
  getStashedFileInfo,
  listFiles,
  listPageFiles,
  normalizeFileTitle,
  previewCompleteFileUpload,
  previewUploadFile,
  revertFile,
  uploadFile,
} from "./media.js";
import { completeFileUploadSchema, uploadFileSchema } from "./server.js";

process.env.MEDIAWIKI_URL ??= "http://localhost";
process.env.READ_ONLY ??= "true";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      chunks += chunk;
    });
    req.on("end", () => resolve(chunks));
    req.on("error", reject);
  });
}

interface MockServer {
  url: string;
  close: () => Promise<void>;
  requests: { pathname: string; body: URLSearchParams; rawBody: string; headers: IncomingMessage["headers"] }[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: URLSearchParams, raw: string) => void | Promise<void>,
): Promise<MockServer> {
  const sockets = new Set<Socket>();
  const requests: MockServer["requests"] = [];

  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const body = new URLSearchParams(raw);
    requests.push({ pathname: req.url ?? "", body, rawBody: raw, headers: req.headers });
    const originalWriteHead = res.writeHead.bind(res);
    res.writeHead = (...args: unknown[]) => {
      const statusCode = args[0] as number;
      let headers: Record<string, number | string | string[]> | undefined;
      if (args.length >= 3) {
        const last = args[args.length - 1];
        if (typeof last === "object" && last !== null) {
          headers = { ...(last as Record<string, number | string | string[]>), Connection: "close" };
        }
      } else if (args.length === 2) {
        const second = args[1];
        if (typeof second === "object" && second !== null) {
          headers = { ...(second as Record<string, number | string | string[]>), Connection: "close" };
        }
      }
      return originalWriteHead(statusCode, headers ?? { Connection: "close" });
    };
    await handler(req, res, body, raw);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          requests,
          close: () =>
            new Promise<void>((res) => {
              for (const socket of sockets) {
                socket.destroy();
              }
              server.close(() => res());
            }),
        });
      } else {
        reject(new Error("Could not get server address"));
      }
    });
    server.on("error", reject);
  });
}

function defaultJsonHeaders(): Record<string, string> {
  return { "Content-Type": "application/json" };
}

function makeClient(
  mock: MockServer,
  overrides?: Partial<ConstructorParameters<typeof MediaWikiClient>[0]>,
): MediaWikiClient {
  return new MediaWikiClient({
    url: mock.url,
    apiEndpoint: `${mock.url}/api.php`,
    username: "bot",
    password: "secret",
    httpTimeoutMs: 5000,
    maxTransferBytes: 50 * 1024 * 1024,
    fileRoots: [],
    uploadUrlHosts: [],
    ...overrides,
  });
}

/** Parse raw multipart form data into { field → value } pairs. */
function parseMultipart(raw: string, contentType: string): Map<string, string> {
  const boundary = contentType.match(/boundary=([^;]+)/)?.[1];
  if (!boundary) return new Map();
  const parts = new Map<string, string>();
  for (const segment of raw.split(`--${boundary}`)) {
    const bodyStart = segment.indexOf("\r\n\r\n");
    if (bodyStart < 0) continue;
    const headers = segment.slice(0, bodyStart);
    const name = headers.match(/name="([^"]+)"/)?.[1];
    if (!name) continue;
    parts.set(name, segment.slice(bodyStart + 4).replace(/\r\n$/, ""));
  }
  return parts;
}

/** Mock server routing login / CSRF / query responses / multipart uploads. */
function apiServer(routes: {
  imageinfo?: (body: URLSearchParams) => Record<string, unknown>;
  allimages?: (body: URLSearchParams) => Record<string, unknown>;
  imageusage?: (body: URLSearchParams) => Record<string, unknown>;
  images?: (body: URLSearchParams) => Record<string, unknown>;
  duplicatefiles?: (body: URLSearchParams) => Record<string, unknown>;
  stashimageinfo?: (body: URLSearchParams) => Record<string, unknown>;
  upload?: (attempt: number, parts: Map<string, string>) => Record<string, unknown>;
  token?: (count: number) => string;
}): Promise<MockServer> {
  let uploadCount = 0;
  let tokenCount = 0;
  return startServer(async (req, res, body, raw) => {
    const isMultipart = (req.headers["content-type"] ?? "").startsWith("multipart/form-data");
    if (isMultipart) {
      uploadCount++;
      const parts = parseMultipart(raw, req.headers["content-type"] ?? "");
      const response = routes.upload?.(uploadCount, parts) ?? {};
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(response));
      return;
    }
    const action = body.get("action");
    if (action === "login") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({ login: { result: "Success" } }));
      return;
    }
    if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
      tokenCount++;
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({ query: { tokens: { csrftoken: routes.token?.(tokenCount) ?? `token-${tokenCount}` } } }));
      return;
    }
    if (action === "query" && body.get("prop") === "imageinfo") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.imageinfo?.(body) ?? { query: { pages: {} } }));
      return;
    }
    if (action === "query" && body.get("list") === "allimages") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.allimages?.(body) ?? { query: { allimages: [] } }));
      return;
    }
    if (action === "query" && body.get("list") === "imageusage") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.imageusage?.(body) ?? { query: { imageusage: [] } }));
      return;
    }
    if (action === "query" && body.get("prop") === "images") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.images?.(body) ?? { query: { pages: {} } }));
      return;
    }
    if (action === "query" && body.get("prop") === "duplicatefiles") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.duplicatefiles?.(body) ?? { query: { pages: {} } }));
      return;
    }
    if (action === "query" && body.get("prop") === "stashimageinfo") {
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify(routes.stashimageinfo?.(body) ?? { query: { pages: {} } }));
      return;
    }
    res.writeHead(200, defaultJsonHeaders());
    res.end(JSON.stringify({}));
  });
}

function imageInfoPage(exists: boolean, info?: Record<string, unknown>): Record<string, unknown> {
  return {
    query: {
      pages: exists
        ? { "1": { pageid: 1, ns: 6, title: info?.canonicaltitle ?? "File:Example.png", imageinfo: [info ?? {}] } }
        : { "-1": { ns: 6, title: "File:Example.png", missing: "" } },
    },
  };
}

const CURRENT_INFO: Record<string, unknown> = {
  timestamp: "2026-09-01T00:00:00Z",
  user: "Bot",
  size: 4242,
  width: 10,
  height: 10,
  url: "https://wiki.example/files/Example.png",
  descriptionurl: "https://wiki.example/File:Example.png",
  sha1: "sha1aaa",
  mime: "image/png",
  canonicaltitle: "File:Example.png",
};

describe("normalizeFileTitle", () => {
  it("adds the File prefix to bare names", () => {
    expect(normalizeFileTitle("Example.png")).toBe("File:Example.png");
  });

  it("normalizes Image and File prefixes", () => {
    expect(normalizeFileTitle("Image:Example.png")).toBe("File:Example.png");
    expect(normalizeFileTitle("file:example.png")).toBe("File:example.png");
  });

  it("passes through other namespaces untouched", () => {
    expect(normalizeFileTitle("Development:Notes.md")).toBe("Development:Notes.md");
  });

  it("matches only the capitalized initial, keeping later case distinct", async () => {
    const mock = await apiServer({
      stashimageinfo: () => ({
        query: {
          stashimageinfo: [
            { sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:Foo.png" },
          ],
        },
      }),
    });
    const client = makeClient(mock);

    const base = {
      fileKey: "k",
      intent: "create" as const,
      comment: "c",
      acknowledgedWarnings: ["exists"],
      expectedStashSha1: "shastash",
      expectedSize: 5,
      expectedMimeType: "image/png",
      descriptionText: "d",
    };

    // A lowercase initial on the caller's side matches the wiki's
    // capitalized one: foo.png == File:Foo.png.
    const ok = await previewCompleteFileUpload(
      { ...base, filename: "foo.png", expectedFilename: "foo.png" },
      client,
    );
    expect(ok.wouldComplete).toBe(false);

    // But case anywhere AFTER the initial makes it a DIFFERENT file:
    // FOO.png must not be treated as File:Foo.png.
    await expect(
      previewCompleteFileUpload(
        { ...base, filename: "FOO.png", expectedFilename: "File:Foo.png" },
        client,
      ),
    ).rejects.toThrow(/conflict/);

    await mock.close();
  });

  it("completes a stash whose title matches only in the initial character", async () => {
    // The wiki canonicalizes File: titles (X.png vs x.png); completion
    // binding must not false-conflict on the capitalized initial.
    const mock = await apiServer({
      stashimageinfo: () => ({
        query: {
          stashimageinfo: [
            { sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:X.png" },
          ],
        },
      }),
      imageinfo: () => imageInfoPage(false),
      upload: (_attempt, parts) => ({
        upload: { result: "Success", filename: parts.get("filename"), pageid: 11 },
      }),
    });
    const client = makeClient(mock);

    // Caller says "x.png" (lowercase); the wiki's stash says "File:X.png".
    const result = await completeFileUpload(
      {
        fileKey: "k",
        filename: "x.png",
        intent: "create",
        comment: "c",
        acknowledgedWarnings: ["exists"],
        expectedStashSha1: "shastash",
        expectedSize: 5,
        expectedMimeType: "image/png",
        expectedFilename: "x.png",
        descriptionText: "d",
      },
      client,
    );
    expect(result.success).toBe(true);

    await mock.close();
  });

  it("rejects empty titles", () => {
    expect(() => normalizeFileTitle("   ")).toThrow(MediaWikiApiError);
  });
});

describe("file discovery and metadata", () => {  it("listFiles enforces the name-sort direction vocabulary", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(listFiles({ sort: "name", direction: "newer" }, client)).rejects.toThrow(/ascending|descending/);
    await expect(listFiles({ sort: "name", direction: "older" }, client)).rejects.toThrow(/ascending|descending/);

    await mock.close();
  });

  it("listFiles rejects timestamp bounds with name sort", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(listFiles({ sort: "name", fromTimestamp: "2026-01-01T00:00:00Z" }, client)).rejects.toThrow(
      /timestamp/,
    );

    await mock.close();
  });

  it("listFiles sends allimages params and returns pagination", async () => {
    const mock = await apiServer({
      allimages: (_body) => ({
        query: {
          allimages: [
            { name: "A.png", timestamp: "2026-01-01T00:00:00Z", size: 10, mime: "image/png", sha1: "a" },
            { name: "B.png", timestamp: "2026-01-02T00:00:00Z", size: 20, mime: "image/png", sha1: "b" },
          ],
        },
      }),
    });
    const client = makeClient(mock);

    const result = await listFiles({ prefix: "A", mime: "image/png", limit: 10 }, client);

    expect(result.files.length).toBe(2);
    expect(result.files[0].name).toBe("A.png");
    expect(result.pagination.exhausted).toBe(true);
    const req = mock.requests.find((r) => r.body.get("list") === "allimages");
    expect(req?.body.get("aisort")).toBe("name");
    expect(req?.body.get("aidir")).toBe("ascending");
    expect(req?.body.get("aiprefix")).toBe("A");
    expect(req?.body.get("aimime")).toBe("image/png");

    await mock.close();
  });

  it("getFileInfo returns current metadata and history with pagination", async () => {
    const mock = await apiServer({
      imageinfo: (body) => {
        const limit = body.get("iilimit");
        const history = [
          { ...CURRENT_INFO, sha1: "sha1aaa" },
          { ...CURRENT_INFO, sha1: "sha1bbb", archivename: "20260901000000!Example.png" },
        ];
        return { query: { pages: { 1: { title: "File:Example.png", imageinfo: limit === "1" ? [history[0]] : history } } } };
      },
    });
    const client = makeClient(mock);

    const result = await getFileInfo("Example.png", { historyLimit: 5 }, client);

    expect(result.exists).toBe(true);
    expect(result.current?.sha1).toBe("sha1aaa");
    expect(result.history.length).toBe(1);
    expect(result.history[0].archivename).toContain("Example.png");
    expect(result.pagination.exhausted).toBe(true);

    await mock.close();
  });
  it("getFileInfo reports missing files without throwing", async () => {
    const mock = await apiServer({ imageinfo: () => imageInfoPage(false) });
    const client = makeClient(mock);

    const result = await getFileInfo("Missing.png", {}, client);

    expect(result.exists).toBe(false);
    expect(result.current).toBeUndefined();

    await mock.close();
  });

  it("media reads log in first when credentials are configured (private wikis)", async () => {
    let loginCount = 0;
    const mock = await startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      const reqAction = body.get("action");
      if (reqAction === "login") {
        loginCount++;
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (reqAction === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      if (reqAction === "query" && body.get("prop") === "imageinfo") {
        res.end(JSON.stringify(imageInfoPage(true, CURRENT_INFO)));
        return;
      }
      if (reqAction === "query" && body.get("list") === "allimages") {
        res.end(JSON.stringify({ query: { allimages: [] } }));
        return;
      }
      if (reqAction === "query" && body.get("list") === "imageusage") {
        res.end(JSON.stringify({ query: { imageusage: [] } }));
        return;
      }
      if (reqAction === "query" && body.get("prop") === "images") {
        res.end(JSON.stringify({ query: { pages: { 1: { title: "P", images: [] } } } }));
        return;
      }
      if (reqAction === "query" && body.get("prop") === "duplicatefiles") {
        res.end(JSON.stringify({ query: { pages: { 1: { title: "File:Example.png", duplicatefiles: [] } } } }));
        return;
      }
      if (reqAction === "query" && body.get("prop") === "stashimageinfo") {
        res.end(JSON.stringify({ query: { stashimageinfo: [{ sha1: "s", size: 1, mime: "image/png", canonicaltitle: "File:X.png" }] } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    // makeClient configures credentials, so every read must login first.
    const client = makeClient(mock);

    await listFiles({ limit: 1 }, client);
    await getFileInfo("Example.png", {}, client);
    await getFileUsage("Example.png", { limit: 1 }, client);
    await listPageFiles("P", { limit: 1 }, client);
    await findDuplicateFiles("Example.png", { limit: 1 }, client);
    await getStashedFileInfo("key", client);

    // login() is idempotent per client, so exactly one login request was
    // made even across six reads; the important invariant is that the
    // reads authenticated at all (no readapidenied path).
    expect(loginCount).toBe(1);

    await mock.close();
  });

  it("stash inspection without login on an anonymous-only deployment", async () => {
    // A client WITHOUT credentials must not attempt a login.
    const mock = await startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      if (body.get("action") === "login") {
        res.end(JSON.stringify({ login: { result: "NeedToken" } }));
        return;
      }
      if (body.get("action") === "query" && body.get("prop") === "stashimageinfo") {
        res.end(JSON.stringify({ query: { stashimageinfo: [{ sha1: "s", size: 1, mime: "image/png", canonicaltitle: "File:X.png" }] } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    const client = makeClient(mock, { username: undefined, password: undefined });

    const stash = await getStashedFileInfo("key", client);
    expect(stash.sha1).toBe("s");
    const loginReqs = mock.requests.filter((r) => r.body.get("action") === "login");
    expect(loginReqs.length).toBe(0);

    await mock.close();
  });

  it("listPageFiles keeps the page title and normalizes returned file titles", async () => {
    const mock = await apiServer({
      images: () => ({
        query: {
          pages: {
            1: {
              title: "Development:MediaWiki MCP",
              images: [
                { ns: 6, title: "File:Logo.png" },
                { ns: 6, title: "Image:Old name.jpg" },
              ],
            },
          },
        },
      }),
    });
    const client = makeClient(mock);

    const result = await listPageFiles("Development/MediaWiki MCP", { limit: 10 }, client);

    expect(result.title).toBe("Development:MediaWiki MCP");
    expect(result.files.map((f) => f.title)).toEqual(["File:Logo.png", "File:Old name.jpg"]);

    await mock.close();
  });

  it("getFileUsage returns pages embedding the file", async () => {
    const mock = await apiServer({
      imageusage: () => ({
        query: { imageusage: [{ pageid: 7, ns: 0, title: "Main Page" }] },
      }),
    });
    const client = makeClient(mock);

    const result = await getFileUsage("Example.png", { limit: 10 }, client);

    expect(result.title).toBe("File:Example.png");
    expect(result.usage[0].title).toBe("Main Page");
    const req = mock.requests.find((r) => r.body.get("list") === "imageusage");
    expect(req?.body.get("iutitle")).toBe("File:Example.png");

    await mock.close();
  });

  it("findDuplicateFiles excludes the file itself", async () => {
    const mock = await apiServer({
      duplicatefiles: () => ({
        query: {
          pages: {
            1: {
              title: "File:Example.png",
              duplicatefiles: [{ name: "File:Copy.png", sha1: "sha1aaa" }],
            },
          },
        },
      }),
    });
    const client = makeClient(mock);

    const result = await findDuplicateFiles("Example.png", { limit: 10 }, client);

    expect(result.duplicates.map((d) => d.name)).toEqual(["File:Copy.png"]);
    const req = mock.requests.find((r) => r.body.get("prop") === "duplicatefiles");
    expect(req?.body.get("titles")).toBe("File:Example.png");

    await mock.close();
  });
});

describe("upload source validation and preview", () => {
  it("rejects malformed base64 before any request", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      previewUploadFile({ filename: "New.png", intent: "create", source: { kind: "base64", value: "not-base64!!" }, comment: "c" }, client),
    ).rejects.toThrow(/invalid/);
    expect(mock.requests.length).toBe(0);

    await mock.close();
  });

  it("rejects over-cap base64 before decoding", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock, { maxTransferBytes: 100 });

    // 32 bytes decodes to 24 bytes — under cap; 2000 chars would exceed.
    await expect(
      previewUploadFile({ filename: "New.png", intent: "create", source: { kind: "base64", value: "a".repeat(2000) }, comment: "c" }, client),
    ).rejects.toThrow(/file-too-large/);
    expect(mock.requests.length).toBe(0);

    await mock.close();
  });

  it("preview validates path sources against configured roots", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "media-preview-"));
    const file = path.join(dir, "x.txt");
    await writeFile(file, "hello");
    try {
      const mock = await apiServer({ imageinfo: () => imageInfoPage(false) });
      const client = makeClient(mock, { fileRoots: [dir] });

      const preview = await previewUploadFile({ filename: "X.txt", intent: "create", source: { kind: "path", value: file }, comment: "c" }, client);

      expect(preview.dryRun).toBe(true);
      expect(preview.exists).toBe(false);
      expect(preview.comment).toBe("c");
      expect((preview.source as { bytes?: number }).bytes).toBe(5);

      await mock.close();
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
    }
  });

  it("preview rejects paths outside the configured roots", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "media-preview-root-"));
    try {
      const mock = await apiServer({});
      const client = makeClient(mock, { fileRoots: [dir] });
      const other = await mkdtemp(path.join(tmpdir(), "media-preview-other-"));
      const file = path.join(other, "x.txt");
      await writeFile(file, "hello");
      try {
        await expect(
          previewUploadFile({ filename: "X.txt", intent: "create", source: { kind: "path", value: file }, comment: "c" }, client),
        ).rejects.toThrow(/source-not-allowed|roots/i);
      } finally {
        await import("node:fs/promises").then((fs) => fs.rm(other, { recursive: true, force: true }));
      }
      await mock.close();
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
    }
  });

  it("preview enforces the upload URL hostname allowlist", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock, { uploadUrlHosts: ["files.example.com"] });

    await expect(
      previewUploadFile({ filename: "X.png", intent: "create", source: { kind: "url", value: "https://evil.example/x.png" }, comment: "c" }, client),
    ).rejects.toThrow(/source-not-allowed|allowlist/);
    expect(mock.requests.length).toBe(0);

    const preview = await previewUploadFile(
      { filename: "X.png", intent: "create", source: { kind: "url", value: "https://files.example.com/x.png" }, comment: "c" },
      client,
    );
    expect(preview.dryRun).toBe(true);

    await mock.close();
  });
});

describe("uploadFile", () => {
  const UPLOADER = (_attempt: number, parts: Map<string, string>) => ({
    upload: { result: "Success", filename: parts.get("filename"), pageid: 10 },
  });

  it("uploads base64 with create intent, comment, and description", async () => {
    const mock = await apiServer({
      imageinfo: () => imageInfoPage(false),
      upload: UPLOADER,
    });
    const client = makeClient(mock);

    const result = await uploadFile(
      {
        filename: "New.png",
        intent: "create",
        source: { kind: "base64", value: "aGVsbG8=" },
        comment: "initial upload",
        descriptionText: "== Summary ==\n{{PD}}",
      },
      client,
    );

    expect(result.success).toBe(true);
    const req = mock.requests.find((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(req).toBeDefined();
    const parts = parseMultipart(req!.rawBody, req!.headers["content-type"] ?? "");
    expect(parts.get("action")).toBe("upload");
    expect(parts.get("filename")).toBe("New.png");
    expect(parts.get("comment")).toBe("initial upload");
    expect(parts.get("text")).toBe("== Summary ==\r\n{{PD}}");
    expect(parts.get("file")).toBe("hello");
    expect(parts.has("url")).toBe(false);

    await mock.close();
  });

  it("requires a comment", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      uploadFile({ filename: "X.png", intent: "create", source: { kind: "base64", value: "aGk=" }, comment: "" }, client),
    ).rejects.toThrow(/comment/);
    // No login/token/upload requests happen for an invalid argument.
    expect(mock.requests.length).toBe(0);

    await mock.close();
  });

  it("rejects create with expectedCurrentSha1 and new-version without it", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      uploadFile(
        {
          filename: "X.png",
          intent: "create",
          source: { kind: "base64", value: "aGk=" },
          comment: "c",
          expectedCurrentSha1: "sha1aaa",
        },
        client,
      ),
    ).rejects.toThrow(/new-version/);

    await expect(
      uploadFile(
        { filename: "X.png", intent: "new-version", source: { kind: "base64", value: "aGk=" }, comment: "c" },
        client,
      ),
    ).rejects.toThrow(/expectedCurrentSha1/);

    await mock.close();
  });

  it("create guard fails with conflict when the file already exists", async () => {
    const mock = await apiServer({ imageinfo: () => imageInfoPage(true, CURRENT_INFO), upload: UPLOADER });
    const client = makeClient(mock);

    await expect(
      uploadFile(
        {
          filename: "Example.png",
          intent: "create",
          source: { kind: "base64", value: "aGVsbG8=" },
          comment: "c",
          descriptionText: "d",
        },
        client,
      ),
    ).rejects.toThrow(/conflict|already exists/);

    // The guard runs before the upload attempt: no multipart request was made.
    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(0);

    await mock.close();
  });

  it("new-version re-checks the current SHA-1 before every attempt (badtoken retry)", async () => {
    let imageinfoQueries = 0;
    const mock = await apiServer({
      imageinfo: () => {
        imageinfoQueries++;
        return imageInfoPage(true, CURRENT_INFO);
      },
      upload: (_attempt) => {
        if (_attempt === 1) return { error: { code: "badtoken", info: "Bad token" } };
        return { upload: { result: "Success", filename: "Example.png" } };
      },
    });
    const client = makeClient(mock);

    const result = await uploadFile(
      {
        filename: "Example.png",
        intent: "new-version",
        source: { kind: "base64", value: "aGVsbG8=" },
        comment: "replace",
        expectedCurrentSha1: "sha1aaa",
      },
      client,
    );

    expect(result.success).toBe(true);
    // The guard ran before the initial attempt and again before the
    // post-badtoken retry; the third imageinfo query is the post-commit
    // sha1 lookup. Two multipart attempts total.
    expect(imageinfoQueries).toBe(3);
    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(2);

    await mock.close();
  });

  it("new-version fails with conflict when the SHA-1 changed on the retry", async () => {
    let query = 0;
    const mock = await apiServer({
      imageinfo: () => {
        query++;
        if (query === 1) return imageInfoPage(true, CURRENT_INFO);
        return imageInfoPage(true, { ...CURRENT_INFO, sha1: "sha1changed" });
      },
      upload: (_attempt) =>
        _attempt === 1 ? { error: { code: "badtoken", info: "Bad token" } } : { upload: { result: "Success" } },
    });
    const client = makeClient(mock);

    await expect(
      uploadFile(
        {
          filename: "Example.png",
          intent: "new-version",
          source: { kind: "base64", value: "aGVsbG8=" },
          comment: "replace",
          expectedCurrentSha1: "sha1aaa",
        },
        client,
      ),
    ).rejects.toThrow(/conflict|changed/);
    // The retried guard must have blocked the retry: exactly one multipart attempt.
    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(1);

    await mock.close();
  });

  it("posts url sources without file parts and keeps the allowlist enforced", async () => {
    const mock = await apiServer({
      imageinfo: () => imageInfoPage(false),
      upload: UPLOADER,
    });
    const client = makeClient(mock, { uploadUrlHosts: ["files.example.com"] });

    await expect(
      uploadFile(
        {
          filename: "X.png",
          intent: "create",
          source: { kind: "url", value: "https://evil.example/x.png" },
          comment: "c",
          descriptionText: "d",
        },
        client,
      ),
    ).rejects.toThrow(/source-not-allowed|allowlist/);

    const result = await uploadFile(
      {
        filename: "X.png",
        intent: "create",
        source: { kind: "url", value: "https://files.example.com/x.png" },
        comment: "c",
        descriptionText: "d",
      },
      client,
    );
    expect(result.success).toBe(true);
    const req = mock.requests.find((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    const parts = parseMultipart(req!.rawBody, req!.headers["content-type"] ?? "");
    expect(parts.get("url")).toBe("https://files.example.com/x.png");
    expect(parts.has("file")).toBe(false);

    await mock.close();
  });

  it("surfaces warnings with stash evidence and never commits", async () => {
    const mock = await apiServer({
      imageinfo: () => imageInfoPage(true, CURRENT_INFO),
      stashimageinfo: (body) => {
        // prop=stashimageinfo returns entries under query.stashimageinfo,
        // NOT under query.pages.
        expect(body.get("siifilekey")).toBe("stash-key-1");
        expect(body.get("siiprop")).toContain("canonicaltitle");
        return {
          query: {
            stashimageinfo: [
              {
                sha1: "shastash",
                size: 5,
                mime: "image/png",
                // MediaWiki stashes warned uploads under a generated internal
                // title, not the requested destination.
                canonicaltitle: "File:20260912050441!phpZx2Kyr.png",
              },
            ],
          },
        };
      },
      upload: () => ({
        upload: {
          result: "Warning",
          warnings: { exists: "A file already exists with this name" },
          filekey: "stash-key-1",
        },
      }),
    });
    const client = makeClient(mock);

    const result = await uploadFile(
      {
        filename: "Example.png",
        intent: "new-version",
        source: { kind: "base64", value: "aGVsbG8=" },
        comment: "replace",
        expectedCurrentSha1: "sha1aaa",
      },
      client,
    );

    expect(result.success).toBe(false);
    expect(result.warning?.code).toBe("exists");
    expect(result.stashed?.sha1).toBe("shastash");
    expect(result.stashed?.fileKey).toBe("stash-key-1");
    expect(result.stashed?.mimeType).toBe("image/png");
    expect(result.stashed?.canonicalTitle).toBe("File:20260912050441!phpZx2Kyr.png");

    await mock.close();
  });
});

describe("completeFileUpload", () => {
  // The real response shape of prop=stashimageinfo: query.stashimageinfo.
  // Warned uploads are stashed under a generated internal title, NOT the
  // requested destination.
  const STASH_RESPONSE = {
    query: {
      stashimageinfo: [
        {
          sha1: "shastash",
          size: 5,
          mime: "image/png",
          canonicaltitle: "File:20260912050441!phpZx2Kyr.png",
        },
      ],
    },
  };
  const EVIDENCE = {
    expectedStashSha1: "shastash",
    expectedSize: 5,
    expectedMimeType: "image/png",
    expectedFilename: "File:X.png",
  };

  it("requires a comment and acknowledged warnings", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      completeFileUpload(
        { fileKey: "k", filename: "X.png", intent: "create", comment: "", acknowledgedWarnings: ["exists"], ...EVIDENCE, descriptionText: "d" },
        client,
      ),
    ).rejects.toThrow(/comment/);

    await expect(
      completeFileUpload(
        { fileKey: "k", filename: "X.png", intent: "create", comment: "c", acknowledgedWarnings: [], ...EVIDENCE, descriptionText: "d" },
        client,
      ),
    ).rejects.toThrow(/acknowledgedWarnings/);

    await mock.close();
  });

  it("refuses completion when the stash evidence is omitted", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    // The fields are compile-time required; cast to test the runtime guard.
    const missing = {
      fileKey: "k",
      filename: "X.png",
      intent: "create" as const,
      comment: "c",
      acknowledgedWarnings: ["exists"],
      descriptionText: "d",
    } as Parameters<typeof completeFileUpload>[0];
    await expect(completeFileUpload(missing, client)).rejects.toThrow(
      /expectedStashSha1|expectedSize|expectedMimeType|expectedFilename/,
    );

    await mock.close();
  });

  it("dry-run preview performs the same evidence and target-guard checks", async () => {
    // Mismatching stash evidence must make the dry-run fail exactly like
    // the confirmed path (no completion possible).
    const bad = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:X.png" }] },
      }),
      imageinfo: () => imageInfoPage(true, CURRENT_INFO),
    });
    const badClient = makeClient(bad);

    await expect(
      previewCompleteFileUpload(
        {
          fileKey: "k",
          filename: "X.png",
          intent: "new-version",
          comment: "c",
          acknowledgedWarnings: ["exists"],
          expectedStashSha1: "different",
          expectedSize: 5,
          expectedMimeType: "image/png",
          expectedFilename: "File:X.png",
          expectedCurrentSha1: "sha1aaa",
        },
        badClient,
      ),
    ).rejects.toThrow(/conflict/);

    await bad.close();

    // Matching evidence but a violated target guard (new-version expects the
    // file to exist with the given SHA-1; the wiki reports a different one)
    // must also fail the dry run.
    const stale = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:X.png" }] },
      }),
      imageinfo: () => imageInfoPage(true, { ...CURRENT_INFO, sha1: "sha1changed" }),
    });
    const staleClient = makeClient(stale);

    await expect(
      previewCompleteFileUpload(
        {
          fileKey: "k",
          filename: "X.png",
          intent: "new-version",
          comment: "c",
          acknowledgedWarnings: ["exists"],
          expectedStashSha1: "shastash",
          expectedSize: 5,
          expectedMimeType: "image/png",
          expectedFilename: "File:X.png",
          expectedCurrentSha1: "sha1aaa",
        },
        staleClient,
      ),
    ).rejects.toThrow(/conflict/);

    await stale.close();

    // Fully matching evidence and target state: the preview passes and
    // never sends a completion request.
    const good = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:X.png" }] },
      }),
      imageinfo: () => imageInfoPage(false),
    });
    const goodClient = makeClient(good);

    const preview = await previewCompleteFileUpload(
      {
        fileKey: "k",
        filename: "X.png",
        intent: "create",
        comment: "c",
        acknowledgedWarnings: ["exists"],
        expectedStashSha1: "shastash",
        expectedSize: 5,
        expectedMimeType: "image/png",
        expectedFilename: "File:X.png",
        descriptionText: "d",
      },
      goodClient,
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.wouldComplete).toBe(false);
    expect(preview.stash.sha1).toBe("shastash");
    // No multipart completion request was ever issued for any of the three
    // servers above (good got no upload response route at all).
    const uploadReqs = good.requests.filter((r) =>
      (r.headers["content-type"] ?? "").startsWith("multipart/form-data"),
    );
    expect(uploadReqs.length).toBe(0);

    await good.close();
  });

  it("rejects a stash belonging to a different filename", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      completeFileUpload(
        {
          fileKey: "k",
          filename: "Other.png",
          intent: "create",
          comment: "c",
          acknowledgedWarnings: ["exists"],
          ...EVIDENCE,
          descriptionText: "d",
        },
        client,
      ),
    ).rejects.toThrow(/conflict/);

    await mock.close();
  });

  it("fails with conflict when stash evidence does not match", async () => {
    const mock = await apiServer({ stashimageinfo: () => STASH_RESPONSE, imageinfo: () => imageInfoPage(false) });
    const client = makeClient(mock);

    await expect(
      completeFileUpload(
        {
          fileKey: "k",
          filename: "X.png",
          intent: "create",
          comment: "c",
          acknowledgedWarnings: ["exists"],
          ...EVIDENCE,
          expectedStashSha1: "different",
          descriptionText: "d",
        },
        client,
      ),
    ).rejects.toThrow(/conflict/);

    await mock.close();
  });

  it("does not conflict on the wiki's generated stash canonical title", async () => {
    // MediaWiki stores warned uploads under a generated internal title
    // (e.g. File:20260912050441!phpZx2Kyr.png) that never equals the
    // requested destination. Completion must succeed regardless.
    const mock = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:20260912050441!phpZx2Kyr.png" }] },
      }),
      imageinfo: () => imageInfoPage(false),
      upload: (_attempt, parts) => ({
        upload: { result: "Success", filename: parts.get("filename"), pageid: 11 },
      }),
    });
    const client = makeClient(mock);

    const result = await completeFileUpload(
      {
        fileKey: "k",
        filename: "X.png",
        intent: "create",
        comment: "c",
        acknowledgedWarnings: ["exists"],
        ...EVIDENCE,
        descriptionText: "d",
      },
      client,
    );
    expect(result.success).toBe(true);

    await mock.close();
  });

  it("completes a duplicate-warning stash with a generated title (create)", async () => {
    const mock = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:20260912050441!phpZx2Kyr.png" }] },
      }),
      imageinfo: () => imageInfoPage(false),
      upload: (_attempt, parts) => ({
        upload: { result: "Success", filename: parts.get("filename"), pageid: 21 },
      }),
    });
    const client = makeClient(mock);

    const result = await completeFileUpload(
      {
        fileKey: "dup-key",
        filename: "MCP-tool-smoke-test.png",
        intent: "create",
        comment: "duplicate acknowledged",
        acknowledgedWarnings: ["duplicate"],
        expectedStashSha1: "shastash",
        expectedSize: 5,
        expectedMimeType: "image/png",
        expectedFilename: "File:MCP-tool-smoke-test.png",
        descriptionText: "d",
      },
      client,
    );
    expect(result.success).toBe(true);

    await mock.close();
  });

  it("completes an exists-warning new-version stash with a generated title", async () => {
    const mock = await apiServer({
      stashimageinfo: () => ({
        query: { stashimageinfo: [{ sha1: "shastash", size: 5, mime: "image/png", canonicaltitle: "File:20260912050441!phpZx2Kyr.png" }] },
      }),
      imageinfo: () => imageInfoPage(true, CURRENT_INFO),
      upload: (_attempt, parts) => ({
        upload: { result: "Success", filename: parts.get("filename"), pageid: 31, newrevid: 9 },
      }),
    });
    const client = makeClient(mock);

    const result = await completeFileUpload(
      {
        fileKey: "exists-key",
        filename: "Example.png",
        intent: "new-version",
        comment: "replacement acknowledged",
        acknowledgedWarnings: ["exists"],
        expectedStashSha1: "shastash",
        expectedSize: 5,
        expectedMimeType: "image/png",
        expectedFilename: "File:Example.png",
        expectedCurrentSha1: "sha1aaa",
      },
      client,
    );
    expect(result.success).toBe(true);

    await mock.close();
  });

  it("completes a stashed upload with filekey and ignorewarnings", async () => {
    const mock = await apiServer({
      stashimageinfo: () => STASH_RESPONSE,
      imageinfo: () => imageInfoPage(false),
      upload: (_attempt, parts) => ({
        upload: { result: "Success", filename: parts.get("filename"), pageid: 11, newrevid: 5 },
      }),
    });
    const client = makeClient(mock);

    const result = await completeFileUpload(
      {
        fileKey: "k",
        filename: "X.png",
        intent: "create",
        comment: "completing",
        acknowledgedWarnings: ["exists"],
        ...EVIDENCE,
        descriptionText: "d",
      },
      client,
    );

    expect(result.success).toBe(true);
    expect(result.pageId).toBe(11);
    const req = mock.requests.find((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    const parts = parseMultipart(req!.rawBody, req!.headers["content-type"] ?? "");
    expect(parts.get("filekey")).toBe("k");
    expect(parts.get("ignorewarnings")).toBe("1");
    expect(parts.get("filename")).toBe("X.png");
    expect(parts.get("comment")).toBe("completing");

    await mock.close();
  });

  it("reports stash expiry through stash-not-found", async () => {
    const mock = await apiServer({
      stashimageinfo: () => ({ error: { code: "stashedfilenotfound", info: "No such file" } }),
    });
    const client = makeClient(mock);

    await expect(
      getStashedFileInfo("expired-key-123", client),
    ).rejects.toThrow(/no longer exists/);

    await mock.close();
  });
});

describe("revertFile", () => {
  it("requires comment, archiveName, and expectedCurrentSha1", async () => {
    const mock = await apiServer({});
    const client = makeClient(mock);

    await expect(
      revertFile({ filename: "X.png", archiveName: "a", comment: "", expectedCurrentSha1: "s" }, client),
    ).rejects.toThrow(/comment/);
    await expect(
      revertFile({ filename: "X.png", archiveName: "", comment: "c", expectedCurrentSha1: "s" }, client),
    ).rejects.toThrow(/archiveName/);
    await expect(
      revertFile({ filename: "X.png", archiveName: "a", comment: "c" }, client),
    ).rejects.toThrow(/expectedCurrentSha1/);

    await mock.close();
  });

  it("reverts to an archived version through filerevert", async () => {
    const mock = await apiServer({
      imageinfo: () => imageInfoPage(true, CURRENT_INFO),
      token: () => "token-1",
    });
    // executeWrite path: action=filerevert is handled by the fallthrough.
    // Add a manual server to assert filerevert params.
    const manual = await startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      if (action === "query" && body.get("prop") === "imageinfo") {
        res.end(JSON.stringify(imageInfoPage(true, CURRENT_INFO)));
        return;
      }
      if (action === "filerevert") {
        res.end(JSON.stringify({ filerevert: { filename: "Example.png", newrevid: 9 } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    const client = makeClient(manual);

    const result = await revertFile(
      { filename: "Example.png", archiveName: "20260901000000!Example.png", comment: "restore", expectedCurrentSha1: "sha1aaa" },
      client,
    );

    expect(result.success).toBe(true);
    expect(result.newRevisionId).toBe(9);
    const req = manual.requests.find((r) => r.body.get("action") === "filerevert");
    expect(req?.body.get("archivename")).toBe("20260901000000!Example.png");
    expect(req?.body.get("comment")).toBe("restore");
    expect(req?.body.get("filename")).toBe("Example.png");

    await manual.close();
    await mock.close();
  });
});

describe("credential-safe downloads", () => {
  it("downloads same-origin bytes with cookies and a byte cap", async () => {
    let sawCookie = false;
    let fileRequests = 0;
    // One composite server for the wiki API AND the file bytes, so the file
    // URL origin equals the configured wiki origin.
    const mock = await startServer(async (req, res, body) => {
      if (req.url?.startsWith("/file")) {
        fileRequests++;
        sawCookie = (req.headers.cookie ?? "").includes("session=abc");
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      if (action === "query" && body.get("prop") === "imageinfo") {
        res.end(
          JSON.stringify(
            imageInfoPage(true, { ...CURRENT_INFO, url: `${mock.url}/file` }),
          ),
        );
        return;
      }
      res.end(JSON.stringify({}));
    });

    const client = makeClient(mock);
    client.jar.store(new Headers({ "Set-Cookie": "session=abc" }));

    const result = await downloadFile("Example.png", {}, client);

    expect(Array.from(result.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(result.mimeType).toBe("image/png");
    expect(result.size).toBe(4);
    expect(fileRequests).toBe(1);
    // Same-origin byte fetch carried the session cookie.
    expect(sawCookie).toBe(true);

    await mock.close();
  }, 15000);

  it("never sends session cookies to a cross-origin file URL", async () => {
    let foreignSawCookie = false;
    const foreign = await startServer(async (req, res) => {
      if (req.url?.startsWith("/file")) {
        foreignSawCookie = (req.headers.cookie ?? "").includes("session=abc");
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });

    // The wiki API server is a DIFFERENT origin from the file CDN.
    const api = await apiServer({
      imageinfo: () => ({ query: { pages: { "1": { title: "File:Example.png", imageinfo: [{ url: `${foreign.url}/file`, sha1: "s", size: 4, mime: "image/png" }] } } } }),
    });
    const client = makeClient(api);
    client.jar.store(new Headers({ "Set-Cookie": "session=abc" }));

    const result = await downloadFile("Example.png", {}, client);

    expect(Array.from(result.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // The CDN must never have seen the bot session cookie.
    expect(foreignSawCookie).toBe(false);
    // The API server itself also receives no cookie for the file bytes.
    expect(
      api.requests.filter((r) => r.pathname.startsWith("/file")).length,
    ).toBe(0);

    await api.close();
    await foreign.close();
  }, 15000);

  it("follows cross-origin redirects manually and drops cookies at the hop", async () => {
    let redirectorSawCookie = false;
    let finalSawCookie = false;
    const final = await startServer(async (req, res) => {
      finalSawCookie = (req.headers.cookie ?? "").includes("session=abc");
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([0x01, 0x02]));
    });
    const redirector = await startServer(async (req, res) => {
      if (req.url?.startsWith("/hop")) {
        redirectorSawCookie = (req.headers.cookie ?? "").includes("session=abc");
        // Redirect from a foreign origin: the same-origin cookie was attached
        // on the FIRST hop only if the start was the wiki origin; here the
        // redirector is foreign both before and after, so no cookie at all.
        res.writeHead(302, { Location: `${final.url}/file` });
        res.end();
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });

    // imageinfo on the wiki API points at the (foreign) redirector.
    const api = await apiServer({
      imageinfo: () => ({
        query: {
          pages: {
            "1": {
              title: "File:Example.png",
              imageinfo: [{ url: `${redirector.url}/hop`, sha1: "s", size: 4, mime: "image/png" }],
            },
          },
        },
      }),
    });
    const client = makeClient(api);
    client.jar.store(new Headers({ "Set-Cookie": "session=abc" }));

    const result = await downloadFile("Example.png", {}, client);

    expect(Array.from(result.bytes)).toEqual([0x01, 0x02]);
    // Foreign hops never carry the session cookie.
    expect(redirectorSawCookie).toBe(false);
    expect(finalSawCookie).toBe(false);

    await api.close();
    await redirector.close();
    await final.close();
  }, 15000);

  it("re-attaches session cookies when a redirect returns to the wiki origin", async () => {
    let sawCookie = false;
    let redirects = 0;
    let serverUrl = "";
    // A single composite server that redirects /hop -> /file, both on the
    // wiki origin, so cookies must be re-attached on the second hop.
    // `serverUrl` is resolved by the time any request is handled (the
    // listen callback resolves before requests are served).
    const mock = await startServer(async (req, res, body) => {
      if (req.url?.startsWith("/hop")) {
        redirects++;
        res.writeHead(307, { Location: `${serverUrl}/file` });
        res.end();
        return;
      }
      if (req.url?.startsWith("/file")) {
        sawCookie = (req.headers.cookie ?? "").includes("session=abc");
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0x0a]));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("prop") === "imageinfo") {
        res.end(
          JSON.stringify(
            imageInfoPage(true, { ...CURRENT_INFO, url: `${serverUrl}/hop` }),
          ),
        );
        return;
      }
      res.end(JSON.stringify({}));
    });
    serverUrl = mock.url;

    const client = makeClient(mock);
    client.jar.store(new Headers({ "Set-Cookie": "session=abc" }));

    const result = await downloadFile("Example.png", {}, client);

    expect(Array.from(result.bytes)).toEqual([0x0a]);
    expect(redirects).toBe(1);
    // The second hop is same-origin again, so the session cookie is sent.
    expect(sawCookie).toBe(true);

    await mock.close();
  }, 15000);
});

describe("uploadFileSchema and completeFileUploadSchema", () => {
  it("requires descriptionText for create and forbids expectedCurrentSha1", () => {
    expect(
      uploadFileSchema.safeParse({
        filename: "X.png",
        intent: "create",
        source: { kind: "base64", value: "aGk=" },
        comment: "c",
        expectedCurrentSha1: "s",
      }).success,
    ).toBe(false);
    expect(
      uploadFileSchema.safeParse({
        filename: "X.png",
        intent: "create",
        source: { kind: "base64", value: "aGk=" },
        comment: "c",
        descriptionText: "d",
      }).success,
    ).toBe(true);
  });

  it("requires expectedCurrentSha1 for new-version and forbids descriptionText", () => {
    const ok = uploadFileSchema.safeParse({
      filename: "X.png",
      intent: "new-version",
      source: { kind: "base64", value: "aGk=" },
      comment: "c",
      expectedCurrentSha1: "s",
    });
    expect(ok.success).toBe(true);
    expect(
      uploadFileSchema.safeParse({
        filename: "X.png",
        intent: "new-version",
        source: { kind: "base64", value: "aGk=" },
        comment: "c",
        descriptionText: "d",
      }).success,
    ).toBe(false);
  });

  it("completeFileUpload requires the evidence fields and intent-matched fields", () => {
    expect(
      completeFileUploadSchema.safeParse({
        fileKey: "k",
        filename: "X.png",
        intent: "create",
        comment: "c",
        acknowledgedWarnings: [],
        descriptionText: "d",
      }).success,
    ).toBe(false);
    // Missing mandatory stash evidence is rejected.
    expect(
      completeFileUploadSchema.safeParse({
        fileKey: "k",
        filename: "X.png",
        intent: "create",
        comment: "c",
        acknowledgedWarnings: ["exists"],
        descriptionText: "d",
      }).success,
    ).toBe(false);
    const full = {
      fileKey: "k",
      filename: "X.png",
      intent: "create",
      comment: "c",
      acknowledgedWarnings: ["exists"],
      expectedStashSha1: "s",
      expectedSize: 5,
      expectedMimeType: "image/png",
      expectedFilename: "File:X.png",
      descriptionText: "d",
    };
    expect(completeFileUploadSchema.safeParse(full).success).toBe(true);
    expect(
      completeFileUploadSchema.safeParse({
        ...full,
        intent: "new-version",
        expectedCurrentSha1: "s",
        descriptionText: undefined,
      }).success,
    ).toBe(true);
    expect(
      completeFileUploadSchema.safeParse({
        ...full,
        intent: "new-version",
        descriptionText: "d",
      }).success,
    ).toBe(false);
  });
});
