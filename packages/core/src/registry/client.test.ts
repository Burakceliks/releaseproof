import { describe, expect, it, vi } from "vitest";
import { ToolError } from "../errors.js";
import {
  MAX_REGISTRY_BYTES,
  MAX_REGISTRY_JSON_BYTES,
  normalizeRegistry,
  readResponseBytes,
  registryBytes,
  registryJson,
  registryUrl,
} from "./client.js";

type FetchMock = ReturnType<
  typeof vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>
>;

function fetchReturning(response: Response | (() => Promise<Response>)): FetchMock {
  return vi.fn(typeof response === "function" ? response : async () => response);
}

function asFetch(mock: FetchMock): typeof fetch {
  return mock as unknown as typeof fetch;
}

describe("normalizeRegistry", () => {
  it("defaults to the public registry with a trailing slash", () => {
    expect(normalizeRegistry()).toBe("https://registry.npmjs.org/");
    expect(normalizeRegistry("https://npm.example.com/npm")).toBe("https://npm.example.com/npm/");
  });

  it.each([
    ["https://host/", "https://host/"],
    ["https://host/npm/", "https://host/npm/"],
    ["https://host/npm", "https://host/npm/"],
  ])("preserves valid registry URL %j", (input, expected) => {
    expect(normalizeRegistry(input)).toBe(expected);
  });

  it.each([
    "https://alice:s3cret@host/",
    "https://alice@host/",
    "https://:s3cret@host/",
    "alice:s3cret@host",
  ])("rejects credentials in %j", (input) => {
    let error: unknown;
    try {
      normalizeRegistry(input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).not.toContain("alice");
    expect((error as Error).message).not.toContain("s3cret");
    expect((error as Error).message).not.toContain(input);
  });

  it("drops query and hash", () => {
    expect(normalizeRegistry("https://npm.example.com/?x=1#y")).toBe("https://npm.example.com/");
  });

  it.each(["ftp://npm.example.com", "not a url", "file:///etc/passwd"])("rejects %j", (input) => {
    expect(() => normalizeRegistry(input)).toThrow(ToolError);
  });
});

describe("registryUrl", () => {
  it("keeps a registry base path, unlike new URL()", () => {
    expect(registryUrl("https://npm.example.com/npm", "/-/stage/x")).toBe(
      "https://npm.example.com/npm/-/stage/x",
    );
    expect(registryUrl(undefined, "/-/npm/v1/keys")).toBe(
      "https://registry.npmjs.org/-/npm/v1/keys",
    );
  });

  it("refuses paths that are not registry-relative", () => {
    expect(() => registryUrl(undefined, "https://evil.example/x")).toThrow(ToolError);
  });
});

describe("registryJson", () => {
  it.each([
    "https://alice:s3cret@host/",
    "https://alice@host/",
    "https://:s3cret@host/",
    "alice:s3cret@host",
  ])("rejects credential-bearing registry URL %j before fetch", async (registry) => {
    const mock = fetchReturning(new Response("{}", { status: 200 }));
    const error = await registryJson("/x", { registry, fetch: asFetch(mock) }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).not.toContain("alice");
    expect((error as Error).message).not.toContain("s3cret");
    expect((error as Error).message).not.toContain(registry);
    expect(mock).not.toHaveBeenCalled();
  });

  it("sends the token and accept header and parses JSON", async () => {
    const mock = fetchReturning(new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    await expect(
      registryJson("/-/stage/abc", { token: "tok", fetch: asFetch(mock) }),
    ).resolves.toEqual({ ok: 1 });
    const [url, init] = mock.mock.calls[0] ?? [];
    expect(url).toBe("https://registry.npmjs.org/-/stage/abc");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer tok",
      accept: "application/json",
      "user-agent": "releaseproof",
    });
  });

  it("sends no authorization header without a token", async () => {
    const mock = fetchReturning(new Response("{}", { status: 200 }));
    await registryJson("/x", { fetch: asFetch(mock) });
    const [, init] = mock.mock.calls[0] ?? [];
    expect(init?.headers).not.toHaveProperty("authorization");
  });

  it("returns null on 404", async () => {
    const mock = fetchReturning(new Response("nope", { status: 404 }));
    await expect(registryJson("/x", { fetch: asFetch(mock) })).resolves.toBeNull();
  });

  it("throws ToolError with a token hint on 401/403", async () => {
    const mock = fetchReturning(new Response("", { status: 403 }));
    await expect(registryJson("/x", { fetch: asFetch(mock) })).rejects.toThrow(
      /HTTP 403 for \/x \(check your npm token/,
    );
  });

  it("throws ToolError on invalid JSON", async () => {
    const mock = fetchReturning(new Response("<html>", { status: 200 }));
    await expect(registryJson("/x", { fetch: asFetch(mock) })).rejects.toThrow(/invalid JSON/);
  });

  it("wraps network errors in ToolError", async () => {
    const mock = fetchReturning(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(registryJson("/x", { fetch: asFetch(mock) })).rejects.toThrow(
      /Request to https:\/\/registry.npmjs.org\/x failed: fetch failed/,
    );
  });
});

describe("registryBytes", () => {
  it("returns the body as a Buffer", async () => {
    const mock = fetchReturning(new Response(Buffer.from([1, 2, 3]), { status: 200 }));
    const bytes = await registryBytes("/-/stage/abc/tarball", { fetch: asFetch(mock) });
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect([...bytes]).toEqual([1, 2, 3]);
  });

  it("treats 404 as an error, not as empty bytes", async () => {
    const mock = fetchReturning(new Response("", { status: 404 }));
    await expect(registryBytes("/x", { fetch: asFetch(mock) })).rejects.toThrow(ToolError);
  });
});

describe.each(["JSON", "tarball"] as const)("%s registry token transport", (kind) => {
  const load = (registry: string, token: string | undefined, mock: FetchMock) => {
    const options = { registry, token, fetch: asFetch(mock) };
    return kind === "JSON" ? registryJson("/x", options) : registryBytes("/x", options);
  };

  it.each([
    "http://npm.example.com/",
    "http://localhost.evil.example/",
    "http://127.0.0.1.evil.example/",
    "http://[2001:db8::1]/",
    "http://user:npm_test_secret@npm.example.com/",
  ])(
    "refuses authenticated HTTP to %s before fetch without exposing the token",
    async (registry) => {
      const mock = fetchReturning(new Response("{}"));
      const error = await load(registry, "npm_test_secret", mock).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ToolError);
      if (registry.includes("@")) {
        expect((error as Error).message).toContain("***@npm.example.com/");
        expect((error as Error).message).not.toContain("user:");
      } else {
        expect((error as Error).message).toContain("https://");
      }
      expect((error as Error).message).not.toContain("npm_test_secret");
      expect(mock).not.toHaveBeenCalled();
    },
  );

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "preserves authenticated HTTP to loopback %s",
    async (host) => {
      const mock = fetchReturning(new Response("{}"));
      await load(`http://${host}:4873/`, "local_token", mock);
      expect(mock).toHaveBeenCalledExactlyOnceWith(
        `http://${host}:4873/x`,
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: "Bearer local_token" }),
        }),
      );
    },
  );

  it("preserves unauthenticated remote HTTP", async () => {
    const mock = fetchReturning(new Response("{}"));
    await load("http://npm.example.com/", undefined, mock);
    expect(mock).toHaveBeenCalledExactlyOnceWith(
      "http://npm.example.com/x",
      expect.objectContaining({
        headers: expect.not.objectContaining({ authorization: expect.anything() }),
      }),
    );
  });

  it("preserves authenticated HTTPS", async () => {
    const mock = fetchReturning(new Response("{}"));
    await load("https://npm.example.com/", "https_token", mock);
    expect(mock).toHaveBeenCalledExactlyOnceWith(
      "https://npm.example.com/x",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer https_token" }),
      }),
    );
  });
});

describe("readResponseBytes size limits", () => {
  it("refuses an oversized Content-Length without reading the body stream", async () => {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    });
    const response = new Response(stream, {
      headers: { "content-length": String(MAX_REGISTRY_BYTES + 1) },
    });
    await expect(
      readResponseBytes(response, MAX_REGISTRY_BYTES, "registry response for /pkg.tgz"),
    ).rejects.toThrow(/larger than 512 MiB/);
    expect(pulled).toBe(false);
  });

  it("aborts a streamed body without Content-Length as soon as it passes the cap", async () => {
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64));
      },
    });
    const response = new Response(stream);
    await expect(
      readResponseBytes(response, 100, "registry response for /pkg.tgz"),
    ).rejects.toThrow(/larger than 100 bytes/);
    expect(chunksPulled).toBeGreaterThanOrEqual(2);
    expect(chunksPulled).toBeLessThanOrEqual(3);
  });

  it("reads normal JSON and binary responses within the cap unchanged", async () => {
    const jsonMock = fetchReturning(new Response(JSON.stringify({ ok: true })));
    await expect(registryJson("/pkg", { fetch: asFetch(jsonMock) })).resolves.toEqual({ ok: true });

    const binMock = fetchReturning(new Response(new Uint8Array([1, 2, 3, 4])));
    const buf = await registryBytes("/pkg.tgz", { fetch: asFetch(binMock) });
    expect([...buf]).toEqual([1, 2, 3, 4]);
    expect(MAX_REGISTRY_JSON_BYTES).toBe(32 * 1024 * 1024);
  });

  it("retries transient 503 and honours Retry-After, never retrying 404", async () => {
    const sleeps: number[] = [];
    const notes: string[] = [];
    const noopSleep = async (ms: number) => {
      sleeps.push(ms);
    };
    let calls = 0;
    const flaky = asFetch(
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
            return new Response("busy", { status: 503, headers: { "retry-after": "5" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    await expect(
      registryJson("/pkg", {
        fetch: flaky,
        sleep: noopSleep,
        onProgress: (line) => notes.push(line),
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([5_000]);
    expect(notes[0]).toContain("503");

    let notFoundCalls = 0;
    const notFound = asFetch(
      vi.fn(async () => {
        notFoundCalls += 1;
        return new Response("missing", { status: 404 });
      }),
    );
    await expect(
      registryJson("/missing", { fetch: notFound, sleep: noopSleep }),
    ).resolves.toBeNull();
    expect(notFoundCalls).toBe(1);

    let always503Calls = 0;
    const always503 = asFetch(
      vi.fn(async () => {
        always503Calls += 1;
        return new Response("down", { status: 503 });
      }),
    );
    await expect(registryJson("/down", { fetch: always503, sleep: noopSleep })).rejects.toThrow(
      /HTTP 503/,
    );
    expect(always503Calls).toBe(3);
  });
});
