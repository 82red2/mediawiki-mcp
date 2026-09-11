import { describe, it, expect } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import {
  MediaWikiClient,
  MediaWikiApiError,
  deletePage,
  editPage,
  movePage,
  previewEditPage,
  searchPages,
} from "./mediawiki.js";
import {
  deletePageSchema,
  editPageSchema,
  mapCode,
  movePageSchema,
  toToolError,
} from "./server.js";
import type { SearchResult } from "./types.js";

// getLogger calls getConfig, which needs a minimal environment even though the
// tests instantiate MediaWikiClient directly with mock endpoints.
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
  handler: (req: IncomingMessage, res: ServerResponse, body: URLSearchParams) => void | Promise<void>,
): Promise<MockServer> {
  const sockets = new Set<Socket>();
  const requests: MockServer["requests"] = [];

  const server = createServer(async (req, res) => {
    const chunks = await readBody(req);
    const body = new URLSearchParams(chunks);
    requests.push({ pathname: req.url ?? "", body, rawBody: chunks, headers: req.headers });

    // Force Connection: close on every response so Node's fetch agent does not
    // sit on a pooled connection for multiple seconds between retries.
    const originalWriteHead = res.writeHead.bind(res);
    res.writeHead = (...args: unknown[]) => {
      const statusCode = args[0] as number;
      let headers: Record<string, number | string | string[]> | undefined;

      // Common signatures: (status, headers) or (status, message, headers).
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

    await handler(req, res, body);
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

function makeClient(mock: MockServer, overrides?: Partial<ConstructorParameters<typeof MediaWikiClient>[0]>): MediaWikiClient {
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

function makeResults(start: number, count: number): SearchResult[] {
  return Array.from({ length: count }, (_, i) => ({
    ns: 0,
    title: `Page ${start + i}`,
    pageid: start + i,
    size: 100,
    wordcount: 10,
    snippet: "snippet",
    timestamp: "2026-09-04T00:00:00Z",
  }));
}

/** Mock server that serves `pages` of search results with continue traversal. */
function searchServer(
  pages: SearchResult[][],
  totalHits: number,
  pageSize = 50,
): Promise<MockServer> {
  return startServer(async (_req, res, body) => {
    res.writeHead(200, defaultJsonHeaders());
    const sroffset = body.get("sroffset");
    const pageIndex = sroffset === null ? 0 : Number(sroffset) / pageSize;
    const page = pages[pageIndex] ?? [];
    const response: Record<string, unknown> = {
      query: { searchinfo: { totalhits: totalHits }, search: page },
    };
    if (pageIndex < pages.length - 1) {
      response.continue = { continue: "-||", sroffset: (pageIndex + 1) * pageSize };
    }
    res.end(JSON.stringify(response));
  });
}

const extractSearch = (data: Record<string, unknown>): SearchResult[] =>
  ((data.query as { search?: SearchResult[] } | undefined)?.search ?? []);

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

describe("MediaWikiClient hardened request wrapper", () => {
  it("returns parsed JSON on a successful request", async () => {
    const mock = await startServer(async (_req, res, body) => {
      expect(body.get("format")).toBe("json");
      expect(body.get("maxlag")).toBe("5");
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({ query: { search: [] } }));
    });
    const client = makeClient(mock);

    const data = await client.apiRequestData({ action: "query", list: "search" });
    expect(data).toEqual({ query: { search: [] } });

    await mock.close();
  });

  it("throws a timeout error when the server is too slow", async () => {
    const mock = await startServer(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });
    const client = makeClient(mock, { httpTimeoutMs: 100 });

    await expect(client.apiRequestData({ action: "query" })).rejects.toThrow(
      /timed out/,
    );

    await mock.close();
  });

  it("retries on 5xx and eventually succeeds", async () => {
    let count = 0;
    const mock = await startServer(async (_req, res) => {
      count++;
      if (count < 3) {
        res.writeHead(500);
        res.end("Internal Server Error");
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({ ok: true }));
    });
    const client = makeClient(mock);

    const data = await client.apiRequestData({ action: "query" });
    expect(data).toEqual({ ok: true });
    expect(count).toBe(3);
    expect(mock.requests.length).toBe(3);

    await mock.close();
  });

  it("honors Retry-After on 429", async () => {
    let count = 0;
    const mock = await startServer(async (_req, res) => {
      count++;
      if (count === 1) {
        res.writeHead(429, { "Retry-After": "1", "Content-Type": "text/plain" });
        res.end("Rate limited");
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({ ok: true }));
    });
    const client = makeClient(mock);

    const start = Date.now();
    const data = await client.apiRequestData({ action: "query" });
    const elapsed = Date.now() - start;

    expect(data).toEqual({ ok: true });
    expect(count).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(900);

    await mock.close();
  });

  it(
    "retries on maxlag API errors",
    async () => {
      let count = 0;
      const mock = await startServer(async (_req, res) => {
        count++;
        res.writeHead(200, defaultJsonHeaders());
        if (count === 1) {
          res.end(JSON.stringify({ error: { code: "maxlag", info: "Server lag" } }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
      const client = makeClient(mock);

      const data = await client.apiRequestData({ action: "query" });
      expect(data).toEqual({ ok: true });
      expect(count).toBe(2);

      await mock.close();
    },
    10000,
  );

  it("truncates responses larger than maxBytes", async () => {
    const body = JSON.stringify({ huge: "x".repeat(2000) });
    const mock = await startServer(async (_req, res) => {
      res.writeHead(200, { "Content-Length": String(body.length), ...defaultJsonHeaders() });
      res.end(body);
    });
    const client = makeClient(mock);

    const result = await client.apiRequest(
      { action: "query" },
      { maxBytes: 100 },
    );
    expect(result).toMatchObject({ truncated: true, fullSize: body.length });

    await mock.close();
  });

  it("respects retries=0 to disable retrying", async () => {
    let count = 0;
    const mock = await startServer(async (_req, res) => {
      count++;
      res.writeHead(500);
      res.end("err");
    });
    const client = makeClient(mock);

    await expect(
      client.apiRequestData({ action: "query" }, { retries: 0 }),
    ).rejects.toThrow(/HTTP 500|http_error/);
    expect(count).toBe(1);

    await mock.close();
  });
});

describe("MediaWikiClient CSRF token auto-refresh", () => {
  function tokenServer(
    onEdit: (token: string, requestIndex: number) => Record<string, unknown>,
  ): Promise<MockServer> {
    let editCount = 0;
    let tokenCount = 0;
    return startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());

      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        tokenCount++;
        res.end(JSON.stringify({ query: { tokens: { csrftoken: `token-${tokenCount}` } } }));
        return;
      }
      if (action === "edit") {
        editCount++;
        const token = body.get("token") ?? "unknown";
        res.end(JSON.stringify(onEdit(token, editCount)));
        return;
      }
      res.end(JSON.stringify({}));
    });
  }

  it("refreshes the CSRF token and retries once on badtoken", async () => {
    const mock = await tokenServer((token, _index) => {
      if (token === "token-1") {
        return { error: { code: "badtoken", info: "Bad token" } };
      }
      return { edit: { result: "Success", pageid: 42, title: "Test" } };
    });
    const client = makeClient(mock);

    const result = await client.executeWrite(
      "edit",
      { action: "edit", title: "Test", text: "hello" },
      (d) =>
        d as {
          edit?: { result: string; pageid?: number; title?: string };
        },
    );

    expect(result.edit?.result).toBe("Success");
    // login + initial token + failed edit + refresh token + successful edit
    expect(mock.requests.length).toBe(5);

    await mock.close();
  });

  it("fails fast after one CSRF token refresh", async () => {
    let tokenRequests = 0;
    const mock = await startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        tokenRequests++;
        res.end(
          JSON.stringify({
            query: { tokens: { csrftoken: `token-${tokenRequests}` } },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ error: { code: "badtoken", info: "Bad token" } }));
    });
    const client = makeClient(mock);

    await expect(
      client.executeWrite("edit", { action: "edit", title: "Test", text: "hello" }, (d) => d),
    ).rejects.toThrow(/CSRF token rejected after one refresh/);
    expect(tokenRequests).toBe(2); // initial fetch + refresh

    await mock.close();
  });

  it("does not retry non-badtoken API errors", async () => {
    const mock = await startServer(async (_req, res, body) => {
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
      res.end(JSON.stringify({ error: { code: "protectedpage", info: "Protected" } }));
    });
    const client = makeClient(mock);

    await expect(
      client.executeWrite("edit", { action: "edit", title: "Test", text: "hello" }, (d) => d),
    ).rejects.toThrow(/protectedpage/);
    // login + token + single edit attempt
    expect(mock.requests.length).toBe(3);

    await mock.close();
  });
});

describe("MediaWikiClient multipart writes", () => {
  /** Mock server handling login/token plumbing and multipart uploads. */
  function uploadServer(
    onUpload: (attempt: number) => { status: number; json: Record<string, unknown> } | Record<string, unknown>,
  ): Promise<MockServer> {
    let uploadCount = 0;
    let tokenCount = 0;
    return startServer(async (req, res, body) => {
      const isMultipart = (req.headers["content-type"] ?? "").startsWith("multipart/form-data");
      if (isMultipart) {
        uploadCount++;
        const result = onUpload(uploadCount);
        const failed = result as { status?: number; json?: Record<string, unknown> };
        if (typeof failed.status === "number") {
          res.writeHead(failed.status);
          res.end(JSON.stringify(failed.json ?? {}));
          return;
        }
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify(result));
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
        res.end(JSON.stringify({ query: { tokens: { csrftoken: `token-${tokenCount}` } } }));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });
  }

  function buildForm(token: string): FormData {
    const form = new FormData();
    form.set("action", "upload");
    form.set("filename", "example.txt");
    form.set("comment", "uploading");
    form.set("token", token);
    form.set("file", new Blob(["hello world"], { type: "text/plain" }), "example.txt");
    return form;
  }

  /** Parse the stored raw request body into { field → value } pairs. */
  function partsOf(req: MockServer["requests"][number]): Map<string, string> {
    return parseMultipart(req.rawBody, req.headers["content-type"] ?? "");
  }

  it("posts multipart form data including format, maxlag, token, and file parts", async () => {
    const mock = await uploadServer(() => ({
      upload: { result: "Success", filename: "example.txt" },
    }));
    const client = makeClient(mock);

    const result = await client.executeMultipartWrite(
      "upload",
      buildForm,
      (d) => d as { upload?: { result?: string; filename?: string } },
    );

    expect(result.upload?.result).toBe("Success");
    const uploadReq = mock.requests.find((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReq).toBeDefined();
    expect(uploadReq?.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    const parts = partsOf(uploadReq!);
    expect(parts.get("action")).toBe("upload");
    expect(parts.get("filename")).toBe("example.txt");
    expect(parts.get("comment")).toBe("uploading");
    expect(parts.get("token")).toBe("token-1");
    expect(parts.get("format")).toBe("json");
    expect(parts.get("maxlag")).toBe("5");
    expect(parts.get("file")).toBe("hello world");
    expect(uploadReq?.rawBody).toContain('name="file"; filename="example.txt"');
    expect(uploadReq?.rawBody).toContain("Content-Type: text/plain");

    await mock.close();
  });

  it("does not retry an HTTP 5xx because the upload may already be committed", async () => {
    const mock = await uploadServer(() => ({ status: 500, json: { error: "boom" } }));
    const client = makeClient(mock);

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d),
    ).rejects.toThrow(/HTTP 500/);

    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(1); // no blind retry that could create a second revision

    await mock.close();
  });

  it("cancels the response body when a non-2xx response stalls after headers", async () => {
    let cancelled = false;
    const mock = await startServer(async (req, res, body) => {
      const isMultipart = (req.headers["content-type"] ?? "").startsWith("multipart/form-data");
      if (isMultipart) {
        res.on("error", () => undefined); // client cancels the stream; ignore EPIPE
        res.on("close", () => {
          cancelled = true;
        });
        res.writeHead(500, { "Content-Type": "application/json" });
        res.write('{"error":"boom"');
        await new Promise((resolve) => setTimeout(resolve, 200)); // stall after headers
        return;
      }
      const action = body.get("action");
      if (action === "login") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });
    const client = makeClient(mock);

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d),
    ).rejects.toThrow(/HTTP 500/);
    // The failure is an http_error, not a timeout waiting on the stalled body.
    const second = await client.executeMultipartWrite("upload", buildForm, (d) => d).catch((err) => err);
    expect(second).toBeInstanceOf(MediaWikiApiError);
    expect(second.message).toMatch(/HTTP 500/);
    expect(second.message).not.toMatch(/timed out/);
    // Give the cancellation a moment to propagate to the server.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(cancelled).toBe(true);

    await mock.close();
  }, 15000);

  it("retries a maxlag API error because it is rejected before mutation", async () => {
    const mock = await uploadServer((attempt) =>
      attempt === 1
        ? { error: { code: "maxlag", info: "Server lag" } }
        : { upload: { result: "Success" } },
    );
    const client = makeClient(mock);

    const result = await client.executeMultipartWrite("upload", buildForm, (d) => d);

    expect(result).toMatchObject({ upload: { result: "Success" } });
    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(2); // waiting for the lag is safe
    expect(partsOf(uploadReqs[0]).get("token")).toBe("token-1");
    expect(partsOf(uploadReqs[1]).get("token")).toBe("token-1");

    await mock.close();
  }, 15000);

  it("refreshes the CSRF token and rebuilds the multipart body on badtoken", async () => {
    const mock = await uploadServer((attempt) =>
      attempt === 1
        ? { error: { code: "badtoken", info: "Bad token" } }
        : { upload: { result: "Success" } },
    );
    const client = makeClient(mock);

    const result = await client.executeMultipartWrite(
      "upload",
      buildForm,
      (d) => d as { upload?: { result?: string } },
    );

    expect(result.upload?.result).toBe("Success");
    const uploadReqs = mock.requests.filter((r) => (r.headers["content-type"] ?? "").startsWith("multipart/form-data"));
    expect(uploadReqs.length).toBe(2);
    expect(partsOf(uploadReqs[0]).get("token")).toBe("token-1");
    expect(partsOf(uploadReqs[1]).get("token")).toBe("token-2");
    expect(partsOf(uploadReqs[0]).get("file")).toBe("hello world");
    expect(partsOf(uploadReqs[1]).get("file")).toBe("hello world");

    await mock.close();
  });

  it("fails fast after one CSRF token refresh on persistent badtoken", async () => {
    let tokenRequests = 0;
    const mock = await startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      const action = body.get("action");
      if (action === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        tokenRequests++;
        res.end(JSON.stringify({ query: { tokens: { csrftoken: `token-${tokenRequests}` } } }));
        return;
      }
      res.end(JSON.stringify({ error: { code: "badtoken", info: "Bad token" } }));
    });
    const client = makeClient(mock);

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d),
    ).rejects.toThrow(/CSRF token rejected after one refresh/);
    expect(tokenRequests).toBe(2);

    await mock.close();
  });

  it("surfaces response_too_large when the response exceeds the byte cap", async () => {
    const mock = await uploadServer(() => ({
      upload: { result: "Success", padding: "x".repeat(2000) },
    }));
    const client = makeClient(mock);

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d, { maxBytes: 100 }),
    ).rejects.toThrow(/response_too_large/);

    await mock.close();
  });

  it("throws a timeout error when the server is too slow", async () => {
    const mock = await startServer(async (_req, res, body) => {
      const action = body.get("action");
      if (action === "login") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      res.writeHead(200, defaultJsonHeaders());
      res.end(JSON.stringify({}));
    });
    const client = makeClient(mock, { httpTimeoutMs: 100 });

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d),
    ).rejects.toThrow(/timed out/);

    await mock.close();
  });

  it("times out while the response body is still streaming", async () => {
    // Headers arrive immediately, but the body trickles past the timeout —
    // the abort must stay armed until the body has been fully read.
    const mock = await startServer(async (_req, res, body) => {
      res.on("error", () => undefined); // client aborts mid-body; ignore EPIPE
      const action = body.get("action");
      if (action === "login") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (action === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.writeHead(200, defaultJsonHeaders());
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      res.writeHead(200, defaultJsonHeaders());
      res.write("{\"upload\":{\"result\":\"");
      await new Promise((resolve) => setTimeout(resolve, 200));
      res.end("Success\"}}");
    });
    const client = makeClient(mock, { httpTimeoutMs: 100 });

    await expect(
      client.executeMultipartWrite("upload", buildForm, (d) => d),
    ).rejects.toThrow(/timed out/);
    // The failure is a timeout, not a JSON parse of a partial body.
    const second = await client.executeMultipartWrite("upload", buildForm, (d) => d).catch((err) => err);
    expect(second).toBeInstanceOf(MediaWikiApiError);
    expect(second.message).toMatch(/timed out/);
    expect(second.message).not.toMatch(/invalid_json/);

    await mock.close();
  });
});

describe("MediaWikiClient readBinaryResponse", () => {
  it("returns the response bytes within the cap", async () => {
    const mock = await startServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });
    const client = makeClient(mock);

    const res = await fetch(`${mock.url}/file`);
    const bytes = await client.readBinaryResponse(res, 10 * 1024);

    expect(Array.from(bytes)).toEqual([0x89, 0x50, 0x4e, 0x47]);

    await mock.close();
  });

  it("rejects and cancels the stream when Content-Length exceeds the cap", async () => {
    let cancelled = false;
    const mock = await startServer(async (_req, res) => {
      res.on("error", () => undefined); // client cancels the stream; ignore EPIPE
      res.on("close", () => {
        cancelled = true;
      });
      res.writeHead(200, { "Content-Length": "4096", "Content-Type": "application/octet-stream" });
      res.write(Buffer.alloc(4096, 1));
    });
    const client = makeClient(mock);

    const res = await fetch(`${mock.url}/file`);
    await expect(
      client.readBinaryResponse(res, 100),
    ).rejects.toThrow(/file-too-large/);
    // Give the cancellation a moment to propagate to the server.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(cancelled).toBe(true);

    await mock.close();
  });
});

describe("edit-page dry-run preview", () => {
  function previewServer(existingTitle: string, existingWikitext: string): Promise<MockServer> {
    return startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());

      const action = body.get("action");
      if (action === "query" && body.get("meta") === "siteinfo") {
        res.end(
          JSON.stringify({
            query: {
              namespaces: {
                "0": { "*": "", canonical: "" },
                "1": { "*": "Talk", canonical: "Talk" },
              },
              namespacealiases: [{ id: 1, alias: "Discussion" }],
            },
          }),
        );
        return;
      }

      if (action === "parse") {
        const page = body.get("page");
        if (page === existingTitle) {
          res.end(
            JSON.stringify({
              parse: {
                title: existingTitle,
                pageid: 42,
                text: { "*": "<p>rendered</p>" },
                wikitext: { "*": existingWikitext },
                properties: { contentmodel: "wikitext" },
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ error: { code: "missingtitle", info: "Missing" } }));
        return;
      }

      res.end(JSON.stringify({}));
    });
  }

  it("previews an edit on an existing page", async () => {
    const existing = "line one\nline two\nline three";
    const mock = await previewServer("Existing", existing);
    const client = makeClient(mock);

    const preview = await previewEditPage(
      "Existing",
      "line one\nline two changed\nline three\nline four",
      client,
    );

    expect(preview.dryRun).toBe(true);
    expect(preview.title).toBe("Existing");
    expect(preview.exists).toBe(true);
    expect(preview.pageId).toBe(42);
    expect(preview.contentModel).toBe("wikitext");
    expect(preview.currentSize).toBe(existing.length);
    expect(preview.addedLines).toBe(2); // "line two changed" + "line four"
    expect(preview.removedLines).toBe(1); // "line two"

    await mock.close();
  });

  it("previews creation of a new page", async () => {
    const mock = await previewServer("Existing", "old content");
    const client = makeClient(mock);

    const preview = await previewEditPage("NewPage", "brand new content", client);

    expect(preview.dryRun).toBe(true);
    expect(preview.title).toBe("NewPage");
    expect(preview.exists).toBe(false);
    expect(preview.pageId).toBeUndefined();
    expect(preview.currentSize).toBe(0);
    expect(preview.newSize).toBe("brand new content".length);
    expect(preview.addedLines).toBe(1);
    expect(preview.removedLines).toBe(0);
    expect(preview.message).toMatch(/will be created/);

    await mock.close();
  });

  it("resolves namespace aliases in the preview", async () => {
    const mock = await previewServer("Talk:Existing", "old content");
    const client = makeClient(mock);

    const preview = await previewEditPage("Discussion:Existing", "new content", client);

    expect(preview.title).toBe("Talk:Existing");
    expect(preview.exists).toBe(true);

    await mock.close();
  });
});

describe("structured error payloads", () => {
  function parseError(result: ReturnType<typeof toToolError>): {
    error: { code: string; action: string; message: string; details?: Record<string, unknown> };
  } {
    expect(result.isError).toBe(true);
    const text = result.content[0];
    expect(text.type).toBe("text");
    return JSON.parse((text as { type: "text"; text: string }).text);
  }

  it("maps MediaWiki API error codes onto the fixed vocabulary", () => {
    expect(mapCode("missingtitle")).toBe("not-found");
    expect(mapCode("page_not_found")).toBe("not-found");
    expect(mapCode("nosuchpageid")).toBe("not-found");
    expect(mapCode("invalidtitle")).toBe("not-found");
    expect(mapCode("protectedpage")).toBe("permission-denied");
    expect(mapCode("permissiondenied")).toBe("permission-denied");
    expect(mapCode("readapidenied")).toBe("permission-denied");
    expect(mapCode("writeapidenied")).toBe("permission-denied");
    expect(mapCode("badtoken")).toBe("badtoken");
    expect(mapCode("ratelimited")).toBe("ratelimited");
    expect(mapCode("timeout")).toBe("timeout");
    expect(mapCode("some-unknown-code")).toBe("api-error");
  });

  it("returns a structured payload for a MediaWikiApiError", () => {
    const result = toToolError(
      new MediaWikiApiError("missingtitle", "Page does not exist", { title: "Foo" }),
      "read-page",
    );
    const payload = parseError(result);
    expect(payload.error).toEqual({
      code: "not-found",
      action: "read-page",
      message: "MediaWiki API error missingtitle: Page does not exist",
      details: { title: "Foo" },
    });
  });

  it("omits details when the MediaWikiApiError has no extra context", () => {
    const result = toToolError(
      new MediaWikiApiError("badtoken", "CSRF token rejected"),
      "edit-page",
    );
    const payload = parseError(result);
    expect(payload.error.code).toBe("badtoken");
    expect(payload.error.action).toBe("edit-page");
    expect(payload.error.details).toBeUndefined();
  });

  it("returns an internal error for a generic Error", () => {
    const result = toToolError(new Error("boom"), "search-pages");
    const payload = parseError(result);
    expect(payload.error).toEqual({
      code: "internal",
      action: "search-pages",
      message: "boom",
    });
  });

  it("returns an internal error for a non-Error value", () => {
    const result = toToolError("string failure", "move-page");
    const payload = parseError(result);
    expect(payload.error.code).toBe("internal");
    expect(payload.error.message).toBe("Unknown error");
  });
});

describe("write tools forward summary/reason to the API", () => {
  function writeServer(
    action: string,
    response: Record<string, unknown>,
  ): Promise<MockServer> {
    return startServer(async (_req, res, body) => {
      res.writeHead(200, defaultJsonHeaders());
      const reqAction = body.get("action");
      if (reqAction === "login") {
        res.end(JSON.stringify({ login: { result: "Success" } }));
        return;
      }
      if (reqAction === "query" && body.get("meta") === "tokens" && body.get("type") === "csrf") {
        res.end(JSON.stringify({ query: { tokens: { csrftoken: "token-1" } } }));
        return;
      }
      if (reqAction === action) {
        res.end(JSON.stringify(response));
        return;
      }
      res.end(JSON.stringify({}));
    });
  }

  it("editPage forwards the summary", async () => {
    const mock = await writeServer("edit", {
      edit: { result: "Success", pageid: 1, title: "Test" },
    });
    const client = makeClient(mock);

    await editPage("Test", "hello", "my summary", false, true, client);

    const editReq = mock.requests.find((r) => r.body.get("action") === "edit");
    expect(editReq?.body.get("summary")).toBe("my summary");

    await mock.close();
  });

  it("deletePage forwards the reason", async () => {
    const mock = await writeServer("delete", {
      delete: { title: "Test", pageid: 1, logid: 1 },
    });
    const client = makeClient(mock);

    await deletePage("Test", "my reason", client);

    const delReq = mock.requests.find((r) => r.body.get("action") === "delete");
    expect(delReq?.body.get("reason")).toBe("my reason");

    await mock.close();
  });

  it("movePage forwards the reason", async () => {
    const mock = await writeServer("move", {
      move: { from: "A", to: "B", reason: "my reason" },
    });
    const client = makeClient(mock);

    await movePage("A", "B", "my reason", client);

    const moveReq = mock.requests.find((r) => r.body.get("action") === "move");
    expect(moveReq?.body.get("reason")).toBe("my reason");

    await mock.close();
  });
});

describe("mandatory summary/reason schemas", () => {
  it("edit-page requires summary", () => {
    expect(editPageSchema.safeParse({ title: "T", content: "C" }).success).toBe(false);
    expect(
      editPageSchema.safeParse({ title: "T", content: "C", summary: "s" }).success,
    ).toBe(true);
  });

  it("delete-page requires reason", () => {
    expect(deletePageSchema.safeParse({ title: "T" }).success).toBe(false);
    expect(deletePageSchema.safeParse({ title: "T", reason: "r" }).success).toBe(true);
  });

  it("move-page requires reason", () => {
    expect(movePageSchema.safeParse({ fromTitle: "A", toTitle: "B" }).success).toBe(false);
    expect(
      movePageSchema.safeParse({ fromTitle: "A", toTitle: "B", reason: "r" }).success,
    ).toBe(true);
  });
});

describe("paginateAll continuation traversal", () => {
  it("traverses continue until exhausted", async () => {
    const mock = await searchServer(
      [makeResults(0, 50), makeResults(50, 50), makeResults(100, 20)],
      120,
    );
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
    );

    expect(result.items.length).toBe(120);
    expect(result.pagesFetched).toBe(3);
    expect(result.exhausted).toBe(true);
    expect(result.capped).toBe(false);
    expect(mock.requests[1].body.get("sroffset")).toBe("50");
    expect(mock.requests[1].body.get("continue")).toBe("-||");
    expect(mock.requests[2].body.get("sroffset")).toBe("100");

    await mock.close();
  });

  it("caps at maxItems", async () => {
    const mock = await searchServer(
      [makeResults(0, 50), makeResults(50, 50), makeResults(100, 20)],
      120,
    );
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
      { maxItems: 75 },
    );

    expect(result.items.length).toBe(75);
    expect(result.pagesFetched).toBe(2);
    expect(result.capped).toBe(true);
    expect(result.exhausted).toBe(false);

    await mock.close();
  });

  it("caps at maxPages", async () => {
    const mock = await searchServer(
      [makeResults(0, 50), makeResults(50, 50), makeResults(100, 20)],
      120,
    );
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
      { maxPages: 1 },
    );

    expect(result.pagesFetched).toBe(1);
    expect(result.capped).toBe(true);
    expect(result.exhausted).toBe(false);

    await mock.close();
  });

  it("stops on byte-cap truncation", async () => {
    const body = JSON.stringify({ query: { search: makeResults(0, 50) } });
    const mock = await startServer(async (_req, res) => {
      res.writeHead(200, { "Content-Length": String(body.length), ...defaultJsonHeaders() });
      res.end(body);
    });
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
      { maxBytes: 100 },
    );

    expect(result.pagesFetched).toBe(1);
    expect(result.capped).toBe(true);
    expect(result.items.length).toBe(0);

    await mock.close();
  });

  it("stops when the wall-clock budget fires", async () => {
    const mock = await startServer(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      res.writeHead(200, defaultJsonHeaders());
      res.end(
        JSON.stringify({
          query: { search: makeResults(0, 50) },
          continue: { continue: "-||", sroffset: 50 },
        }),
      );
    });
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
      { wallClockMs: 50 },
    );

    expect(result.pagesFetched).toBe(1);
    expect(result.capped).toBe(true);

    await mock.close();
  });

  it("returns exhausted for empty results", async () => {
    const mock = await searchServer([[]], 0);
    const client = makeClient(mock);

    const result = await client.paginateAll<SearchResult>(
      { action: "query", list: "search", srsearch: "foo", srlimit: "50" },
      extractSearch,
    );

    expect(result.items).toEqual([]);
    expect(result.pagesFetched).toBe(1);
    expect(result.exhausted).toBe(true);
    expect(result.capped).toBe(false);

    await mock.close();
  });
});

describe("searchPages with pagination", () => {
  it("returns a single page when results fit", async () => {
    const mock = await searchServer([makeResults(0, 10)], 10);
    const client = makeClient(mock);

    const result = await searchPages("foo", 10, client);

    expect(mock.requests.length).toBe(1);
    expect(mock.requests[0].body.get("srlimit")).toBe("10");
    expect(result.query?.search.length).toBe(10);
    expect(result.pagination).toEqual({
      pagesFetched: 1,
      exhausted: true,
      capped: false,
    });

    await mock.close();
  });

  it("continues across pages up to the limit", async () => {
    const mock = await searchServer(
      [makeResults(0, 50), makeResults(50, 50), makeResults(100, 50)],
      150,
    );
    const client = makeClient(mock);

    const result = await searchPages("foo", 100, client);

    expect(mock.requests.length).toBe(2);
    expect(mock.requests[0].body.get("srlimit")).toBe("50");
    expect(mock.requests[1].body.get("sroffset")).toBe("50");
    expect(result.query?.search.length).toBe(100);
    expect(result.query?.searchinfo?.totalhits).toBe(150);
    expect(result.pagination).toEqual({
      pagesFetched: 2,
      exhausted: false,
      capped: true,
    });

    await mock.close();
  });

  it("fetches more than 100 results fully via continuation", async () => {
    const mock = await searchServer(
      [makeResults(0, 50), makeResults(50, 50), makeResults(100, 20)],
      120,
    );
    const client = makeClient(mock);

    const result = await searchPages("foo", 120, client);

    expect(mock.requests.length).toBe(3);
    expect(result.query?.search.length).toBe(120);
    expect(result.query?.searchinfo?.totalhits).toBe(120);
    expect(result.pagination).toEqual({
      pagesFetched: 3,
      exhausted: true,
      capped: false,
    });

    await mock.close();
  });
});
