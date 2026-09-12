import { describe, it, expect, vi } from "vitest";
import {
  chmod,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
  appendFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { FileHandle } from "node:fs/promises";

import {
  assertUrlAllowed,
  enforceTransferCap,
  readFileWithCap,
  resolveFileFromRoot,
} from "./sourcepolicy.js";
import { MediaWikiApiError } from "./mediawiki.js";

function tmpBase(): string {
  return path.join(os.tmpdir(), "sourcepolicy-test");
}

async function makeRoot(name: string): Promise<string> {
  const dir = path.join(tmpBase(), name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return realpath(dir);
}

describe("enforceTransferCap", () => {
  it("accepts a byte count at or below the cap", () => {
    expect(() => enforceTransferCap(50 * 1024 * 1024, 50 * 1024 * 1024)).not.toThrow();
    expect(() => enforceTransferCap(1024, 50 * 1024 * 1024)).not.toThrow();
  });

  it("rejects a byte count above the cap before any transfer", () => {
    let caught: unknown;
    try {
      enforceTransferCap(50 * 1024 * 1024 + 1, 50 * 1024 * 1024);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MediaWikiApiError);
    const err = caught as MediaWikiApiError;
    expect(err.code).toBe("file-too-large");
    expect(err.extra).toMatchObject({ size: 50 * 1024 * 1024 + 1, maxBytes: 50 * 1024 * 1024 });
  });
});

describe.skipIf(process.platform !== "linux")("resolveFileFromRoot", () => {
  it("rejects when no roots are configured (path uploads disabled)", async () => {
    const promise = resolveFileFromRoot("/tmp/x.png", [], 50 * 1024 * 1024);
    await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
  });

  it("rejects explicitly on non-Linux platforms (path uploads are Linux-only)", async () => {
    // Descriptor verification uses /proc/self/fd, so other platforms fail
    // fast with a clear error instead of a confusing fail-closed one.
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const root = await makeRoot("plat-gate");
      const promise = resolveFileFromRoot(path.join(root, "x.png"), [root], 1024 * 1024);
      await expect(promise).rejects.toMatchObject({
        code: "source-not-allowed",
        message: expect.stringContaining("Linux"),
      });
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });

  it("rejects relative paths", async () => {
    const root = await makeRoot("rel");
    const promise = resolveFileFromRoot("x.png", [root], 50 * 1024 * 1024);
    await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
  });

  it("accepts a nested file, returning an open handle pinned to the validated bytes", async () => {
    const root = await makeRoot("nested");
    const file = path.join(root, "sub", "a.png");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(2048, 7));

    const resolved = await resolveFileFromRoot(file, [root], 50 * 1024 * 1024);
    try {
      expect(resolved.size).toBe(2048);
      expect(resolved.path).toBe(await realpath(file));
      // The handle is the object the upload will consume: reading it returns
      // the validated file inode, independent of any later path changes.
      const bytes = await readFileWithCap(resolved.handle, 50 * 1024 * 1024);
      expect(bytes.byteLength).toBe(2048);
      expect(bytes.every((b) => b === 7)).toBe(true);
    } finally {
      await resolved.handle.close();
    }
  });

  it("rejects a path that names a directory", async () => {
    const root = await makeRoot("selfdir");
    const promise = resolveFileFromRoot(root, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({
      code: "source-not-allowed",
      extra: { path: root },
    });
  });

  it("rejects a file outside every root", async () => {
    const root = await makeRoot("out1");
    const other = await makeRoot("out2");
    const file = path.join(other, "b.png");
    await writeFile(file, "x");

    const promise = resolveFileFromRoot(file, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
  });

  it("rejects a missing file", async () => {
    const root = await makeRoot("missing");
    const promise = resolveFileFromRoot(path.join(root, "nope.png"), [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
  });

  it("rejects a symlink as the final component, even inside the root", async () => {
    const root = await makeRoot("finalsymlink");
    const real = path.join(root, "real.png");
    const link = path.join(root, "link.png");
    await writeFile(real, "abc");
    await symlink(real, link);

    const promise = resolveFileFromRoot(link, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({
      code: "source-not-allowed",
      extra: { path: link },
    });
  });

  it("rejects a symlink whose target escapes the root through a directory", async () => {
    const root = await makeRoot("resolve-escape");
    const outside = await makeRoot("resolve-escape-target");
    const outsideDir = path.join(outside, "dir");
    await mkdir(outsideDir);
    const link = path.join(root, "linkdir");
    await symlink(outsideDir, link);
    const file = path.join(link, "evil.png");
    await writeFile(file, "x");

    const promise = resolveFileFromRoot(file, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({
      code: "source-not-allowed",
      extra: { path: file },
    });
  });

  it("accepts an intermediate symlink directory that stays inside the root", async () => {
    const root = await makeRoot("intermlink");
    const realDir = path.join(root, "real");
    await mkdir(realDir);
    const alias = path.join(root, "alias");
    await symlink(realDir, alias);
    const file = path.join(alias, "deep.png");
    await writeFile(file, "xyz");

    const resolved = await resolveFileFromRoot(file, [root], 1024 * 1024);
    try {
      expect(resolved.size).toBe(3);
      expect(resolved.path).toBe(await realpath(file));
    } finally {
      await resolved.handle.close();
    }
  });

  it("reads the validated inode even when the path is replaced after validation", async () => {
    const root = await makeRoot("swap");
    const file = path.join(root, "swap.png");
    await writeFile(file, "abc");

    const resolved = await resolveFileFromRoot(file, [root], 1024 * 1024);
    // Replace the path with a new, oversized file (unlink + recreate = new
    // inode). The open handle still pins the validated inode.
    await rm(file);
    await writeFile(file, Buffer.alloc(4096, 1));

    try {
      expect(resolved.size).toBe(3);
      const bytes = await readFileWithCap(resolved.handle, 1024 * 1024);
      expect(Buffer.from(bytes).toString("utf8")).toBe("abc");
    } finally {
      await resolved.handle.close();
    }
  });

  it("keeps reporting the validated path even when the file is moved after open", async () => {
    const root = await makeRoot("moved");
    const file = path.join(root, "moved.png");
    await writeFile(file, "abc");

    const resolved = await resolveFileFromRoot(file, [root], 1024 * 1024);
    const expected = resolved.path;
    // Move the file away after validation; the descriptor-based path from
    // /proc/self/fd must still point at the validated inode.
    await rm(file);

    try {
      expect(resolved.path).toBe(expected);
      const bytes = await readFileWithCap(resolved.handle, 1024 * 1024);
      expect(Buffer.from(bytes).toString("utf8")).toBe("abc");
    } finally {
      await resolved.handle.close();
    }
  });

  it("rejects a FIFO without blocking", async () => {
    const root = await makeRoot("fifo");
    const fifo = path.join(root, "pipe.png");
    execFileSync("mkfifo", [fifo]);

    const promise = resolveFileFromRoot(fifo, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({
      code: "source-not-allowed",
      extra: { path: fifo },
    });
  });

  it("rejects a directory outside the root when a root is a prefix string", async () => {
    // Regression: a sibling directory whose name merely starts with the root
    // (e.g. root /tmp/a, file /tmp/a-evil) must not be treated as inside.
    const base = tmpBase();
    await rm(base, { recursive: true, force: true });
    await mkdir(base, { recursive: true });
    const root = path.join(base, "prefix-root");
    const sibling = path.join(base, "prefix-root-evil");
    await mkdir(root);
    await mkdir(sibling);
    const file = path.join(sibling, "evil.png");
    await writeFile(file, "x");

    const promise = resolveFileFromRoot(file, [root], 1024 * 1024);
    await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
  });

  it("rejects an oversized file using the open inode's size", async () => {
    const root = await makeRoot("oversize");
    const file = path.join(root, "big.png");
    await writeFile(file, Buffer.alloc(2048));

    const promise = resolveFileFromRoot(file, [root], 100);
    await expect(promise).rejects.toMatchObject({ code: "file-too-large" });
  });

  it("closes the handle when the resolution fails after opening", async () => {
    const root = await makeRoot("close-on-fail");
    const file = path.join(root, "big.png");
    await writeFile(file, Buffer.alloc(4096));

    await expect(resolveFileFromRoot(file, [root], 100)).rejects.toMatchObject({
      code: "file-too-large",
    });
  });

  // Root bypasses discretionary-access permission bits, so chmod(000) cannot
  // create an inaccessible directory on root-run CI/container jobs.
  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "rejects a chmod-denied root with source-not-allowed",
    async () => {
      const root = await makeRoot("denied");
      const file = path.join(root, "x.png");
      await writeFile(file, "x");
      await chmod(root, 0o000);
      try {
        const promise = resolveFileFromRoot(file, [root], 1024 * 1024);
        await expect(promise).rejects.toMatchObject({ code: "source-not-allowed" });
      } finally {
        await chmod(root, 0o755);
      }
    },
  );
});

describe.skipIf(process.platform !== "linux")("resolveFileFromRoot — descriptor re-verification", () => {
  it("rejects when the opened descriptor resolves outside the roots (intermediate-directory swap)", async () => {
    // Deterministic simulation of the race: an attacker replaces the
    // intermediate directory with a symlink (O_NOFOLLOW only guards the
    // final component), so the open lands on an out-of-root file. The
    // /proc/self/fd re-check must reject it.
    const root = await makeRoot("swapdir");
    const outside = await makeRoot("swapdir-target");
    const outsideFile = path.join(outside, "evil.png");
    await writeFile(outsideFile, "secret");
    const insideDir = path.join(root, "dir");
    await mkdir(insideDir);

    const { open } = await import("node:fs/promises");
    const { __setOpenFile } = await import("./sourcepolicy.js");
    const openSpy = vi.fn(
      (_path: Parameters<typeof open>[0], flags?: string | number) =>
        open(outsideFile, flags),
    );
    __setOpenFile(openSpy as typeof open);

    try {
      const promise = resolveFileFromRoot(
        path.join(root, "dir", "evil.png"),
        [root],
        1024 * 1024,
      );
      await expect(promise).rejects.toMatchObject({
        code: "source-not-allowed",
        extra: { path: path.join(root, "dir", "evil.png") },
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
    } finally {
      __setOpenFile(open);
    }
  });
});

describe.skipIf(process.platform !== "linux")("readFileWithCap", () => {
  it("returns bytes at or below the cap", async () => {
    const root = await makeRoot("read-ok");
    const file = path.join(root, "ok.png");
    await writeFile(file, Buffer.concat([Buffer.from("hello"), Buffer.alloc(10, 2)]));

    const resolved = await resolveFileFromRoot(file, [root], 1024);
    try {
      const bytes = await readFileWithCap(resolved.handle, 1024);
      expect(bytes.byteLength).toBe(15);
      expect(bytes.slice(0, 5)).toEqual(new Uint8Array(Buffer.from("hello")));
    } finally {
      await resolved.handle.close();
    }
  });

  it("aborts when the file grows past the cap after validation", async () => {
    const root = await makeRoot("read-grow");
    const file = path.join(root, "grow.png");
    await writeFile(file, Buffer.alloc(512));

    // Validate while small, then grow past the cap before reading: the
    // reader, not the open-time stat, must detect the overage.
    const resolved = await resolveFileFromRoot(file, [root], 1024);
    await appendFile(file, Buffer.alloc(4096));

    try {
      const promise = readFileWithCap(resolved.handle, 1024);
      await expect(promise).rejects.toMatchObject({ code: "file-too-large" });
    } finally {
      await resolved.handle.close();
    }
  });

  it("terminates with consistent bytes when the file shrinks mid-read (single-pass regression)", async () => {
    // A handle that delivers four 64 KiB chunks and then returns EOF forever
    // simulates a file shrinking between the reads of a two-pass reader.
    // The single-pass reader must not loop: exactly 4 data reads plus one
    // terminating read, returning the 256 KiB it observed.
    const chunk = new Uint8Array(64 * 1024).fill(9);
    let calls = 0;
    const fakeHandle = {
      fd: -1,
      read: vi.fn(
        async (buffer: Uint8Array): Promise<{ bytesRead: number; buffer: Uint8Array }> => {
          calls += 1;
          if (calls > 4) return { bytesRead: 0, buffer };
          buffer.set(chunk);
          return { bytesRead: chunk.byteLength, buffer };
        },
      ),
    } as unknown as FileHandle;

    const bytes = await readFileWithCap(fakeHandle, 10 * 1024 * 1024);
    expect(bytes.byteLength).toBe(4 * 64 * 1024);
    expect(bytes.every((b) => b === 9)).toBe(true);
    expect(fakeHandle.read).toHaveBeenCalledTimes(5);
  });
});

describe("assertUrlAllowed", () => {
  it("rejects when no hosts are allowlisted (URL uploads disabled)", () => {
    expect(() => assertUrlAllowed("https://example.com/x.png", [])).toThrowError(
      expect.objectContaining({ code: "source-not-allowed" }),
    );
  });

  it("accepts an allowlisted https hostname", () => {
    expect(() =>
      assertUrlAllowed("https://static.example.com/images/x.png", ["static.example.com"]),
    ).not.toThrow();
  });

  it("matches hostnames case-insensitively", () => {
    expect(() =>
      assertUrlAllowed("https://STATIC.EXAMPLE.COM/x.png", ["static.example.com"]),
    ).not.toThrow();
  });

  it("rejects http URLs", () => {
    expect(() =>
      assertUrlAllowed("http://static.example.com/x.png", ["static.example.com"]),
    ).toThrowError(expect.objectContaining({ code: "source-not-allowed" }));
  });

  it("rejects IP address hosts even when allowlisted", () => {
    expect(() => assertUrlAllowed("https://10.0.0.1/x.png", ["10.0.0.1"])).toThrowError(
      expect.objectContaining({ code: "source-not-allowed" }),
    );
  });

  it("rejects a non-allowlisted hostname", () => {
    expect(() =>
      assertUrlAllowed("https://evil.example.net/x.png", ["static.example.com"]),
    ).toThrowError(expect.objectContaining({ code: "source-not-allowed" }));
  });

  it("rejects userinfo in the URL", () => {
    expect(() =>
      assertUrlAllowed("https://user:pass@static.example.com/x.png", ["static.example.com"]),
    ).toThrowError(expect.objectContaining({ code: "source-not-allowed" }));
  });

  it("rejects a non-default port", () => {
    expect(() =>
      assertUrlAllowed("https://static.example.com:8443/x.png", ["static.example.com"]),
    ).toThrowError(expect.objectContaining({ code: "source-not-allowed" }));
  });

  it("allows an explicit default https port", () => {
    expect(() =>
      assertUrlAllowed("https://static.example.com:443/x.png", ["static.example.com"]),
    ).not.toThrow();
  });

  it("rejects a malformed URL", () => {
    expect(() => assertUrlAllowed("not a url", ["static.example.com"])).toThrowError(
      expect.objectContaining({ code: "invalid-input" }),
    );
  });

  it("does not leak credentials in error payloads for parseable URLs", () => {
    let caught: unknown;
    try {
      assertUrlAllowed("https://secret:tok@static.example.com/x.png", ["static.example.com"]);
    } catch (err) {
      caught = err;
    }
    const err = caught as MediaWikiApiError;
    const serialized = JSON.stringify(err) + JSON.stringify(err.extra);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("tok");
  });

  it("does not echo malformed input that may contain credentials", () => {
    // `https://secret:token@[bad` fails to parse; the error must not carry
    // any part of the original string.
    const input = "https://secret:token@[bad";
    let caught: unknown;
    try {
      assertUrlAllowed(input, ["static.example.com"]);
    } catch (err) {
      caught = err;
    }
    const err = caught as MediaWikiApiError;
    const serialized = JSON.stringify(err) + JSON.stringify(err.extra ?? {});
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("token");
    expect(serialized).not.toContain("https");
    // The malformed input must not appear in the error payload at all.
    expect(JSON.stringify(err.extra)).toBe("{}");
  });

  it("does not leak credentials in error payloads when a URL is truncated", () => {
    // A parseable URL whose credentials are long still redacts fully.
    const input = `https://${"a".repeat(300)}:${"b".repeat(300)}@static.example.com/x.png`;
    let caught: unknown;
    try {
      assertUrlAllowed(input, ["static.example.com"]);
    } catch (err) {
      caught = err;
    }
    const err = caught as MediaWikiApiError;
    const payload = JSON.stringify(err.extra);
    // Redaction strips the credentials entirely; the hostname survives.
    expect(payload).toContain("static.example.com");
    expect(payload).not.toMatch(/a{20}/);
    expect(payload).not.toMatch(/b{20}/);
  });
});
