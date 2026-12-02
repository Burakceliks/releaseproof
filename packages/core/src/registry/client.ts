import { errorMessage, ToolError } from "../errors.js";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

/** Cap for tarball downloads (512 MiB) so a broken or hostile registry cannot exhaust memory. */
export const MAX_REGISTRY_BYTES = 512 * 1024 * 1024;
/** Cap for registry and Rekor JSON documents (32 MiB). */
export const MAX_REGISTRY_JSON_BYTES = 32 * 1024 * 1024;

export interface RegistryOptions {
  /** Registry base URL. Defaults to the public npm registry. */
  registry?: string | undefined;
  /** Bearer token for the registry. When absent, it is looked up in `env` and `npmrcPaths`. */
  token?: string | undefined;
  /** Environment to read NPM_TOKEN / NODE_AUTH_TOKEN from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv | undefined;
  /** .npmrc files to consult for a token. Defaults to the project and user files. */
  npmrcPaths?: string[] | undefined;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch | undefined;
  /** Request timeout in milliseconds. */
  timeoutMs?: number | undefined;
  /** Optional progress callback for retry notices. */
  onProgress?: ((line: string) => void) | undefined;
  /** Injectable sleep for retry backoff tests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** Validates the registry URL and returns it with a trailing slash and no query/hash. */
export function normalizeRegistry(registry: string = DEFAULT_REGISTRY): string {
  let url: URL;
  try {
    url = new URL(registry);
  } catch {
    throw new ToolError("Invalid registry URL");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ToolError(
      `Registry URL must not contain a user name or password (${url.protocol}//***@${url.host}${url.pathname}); give the token with NPM_TOKEN, --token or .npmrc instead`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ToolError("Registry URL must start with https:// or http://");
  }
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  url.search = "";
  url.hash = "";
  return url.href;
}

/**
 * Joins a registry-relative path such as `/-/stage/<id>` onto the registry base. Unlike
 * `new URL(path, base)` this keeps a base path (`https://host/npm/`), like npm does.
 */
export function registryUrl(registry: string | undefined, path: string): string {
  if (!path.startsWith("/")) {
    throw new ToolError(`Registry path must start with "/": "${path}"`);
  }
  return normalizeRegistry(registry) + path.slice(1);
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_DELAYS_MS = [1_000, 3_000];
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_ATTEMPTS = 3;

export interface RetryFetchOptions {
  fetch?: typeof fetch | undefined;
  timeoutMs: number;
  label: string;
  onProgress?: ((line: string) => void) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1_000, MAX_RETRY_AFTER_MS);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return Math.min(Math.max(0, parsed - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const errName = error.name;
  if (error instanceof TypeError || errName === "TimeoutError" || errName === "AbortError") {
    return true;
  }
  const cause = (error as { cause?: { code?: unknown } }).cause;
  const code = typeof cause?.code === "string" ? cause.code : "";
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "ECONNREFUSED";
}

/** Executes fetch with bounded retries for transient GET failures only. */
export async function fetchWithRetry(
  url: string,
  init: Omit<RequestInit, "signal">,
  options: RetryFetchOptions,
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const maxAttempts = method === "GET" ? MAX_ATTEMPTS : 1;
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await doFetch(url, {
        ...init,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      if (!RETRYABLE_STATUSES.has(response.status) || attempt === maxAttempts) {
        return response;
      }
      const delayMs =
        parseRetryAfterMs(response.headers.get("retry-after")) ??
        RETRY_DELAYS_MS[attempt - 1] ??
        3_000;
      const secs = Math.max(1, Math.ceil(delayMs / 1_000));
      options.onProgress?.(`… ${options.label} returned ${response.status}, retrying in ${secs} s`);
      await response.body?.cancel().catch(() => undefined);
      await sleep(delayMs);
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts || !isTransientNetworkError(error)) {
        throw new ToolError(`Request to ${url} failed: ${errorMessage(error)}`, { cause: error });
      }
      const delayMs = RETRY_DELAYS_MS[attempt - 1] ?? 3_000;
      const secs = Math.max(1, Math.ceil(delayMs / 1_000));
      options.onProgress?.(`… ${options.label} request failed, retrying in ${secs} s`);
      await sleep(delayMs);
    }
  }
  throw new ToolError(`Request to ${url} failed: ${errorMessage(lastError)}`, { cause: lastError });
}

async function request(path: string, accept: string, options: RegistryOptions): Promise<Response> {
  const url = registryUrl(options.registry, path);
  const headers: Record<string, string> = { accept, "user-agent": "releaseproof" };
  if (options.token) {
    const target = new URL(url);
    if (
      target.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
    ) {
      throw new ToolError(
        "Refusing to send a registry token over unencrypted HTTP to a non-loopback host; use an https:// registry URL.",
      );
    }
    headers.authorization = `Bearer ${options.token}`;
  }
  // fetch drops the Authorization header on cross-origin redirects, so a registry that
  // bounces us to a CDN never receives the token there.
  return fetchWithRetry(
    url,
    { headers },
    {
      fetch: options.fetch,
      timeoutMs: options.timeoutMs ?? 60_000,
      label: "registry",
      onProgress: options.onProgress,
      sleep: options.sleep,
    },
  );
}

function describeStatus(response: Response, path: string): string {
  const hint =
    response.status === 401 || response.status === 403
      ? " (check your npm token and its permissions)"
      : "";
  return `Registry returned HTTP ${response.status} for ${path}${hint}`;
}

/** Formats a byte cap for error messages: "512 MiB", or plain bytes when it is not whole MiB. */
function formatLimit(maxBytes: number): string {
  const mib = maxBytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${maxBytes} bytes`;
}

/**
 * Reads a response body up to `maxBytes`, checking Content-Length first and aborting the
 * stream as soon as the byte count exceeds the cap.
 */
export async function readResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const tooLarge = () =>
    new ToolError(`${label} is larger than ${formatLimit(maxBytes)}; refusing to read it`);
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw tooLarge();
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw tooLarge();
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throw new ToolError(`${label} could not be read: ${errorMessage(error)}`, { cause: error });
      }
      const { done, value } = chunk;
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** GETs JSON from the registry. Returns null on 404; throws ToolError on other failures. */
export async function registryJson<T>(
  path: string,
  options: RegistryOptions = {},
): Promise<T | null> {
  const response = await request(path, "application/json", options);
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new ToolError(describeStatus(response, path));
  }
  const bytes = await readResponseBytes(
    response,
    MAX_REGISTRY_JSON_BYTES,
    `registry response for ${path}`,
  );
  try {
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch (error) {
    throw new ToolError(`Registry returned invalid JSON for ${path}`, { cause: error });
  }
}

/** GETs raw bytes (a tarball) from the registry. Throws ToolError on any non-2xx status. */
export async function registryBytes(path: string, options: RegistryOptions = {}): Promise<Buffer> {
  const response = await request(path, "application/octet-stream", {
    ...options,
    timeoutMs: options.timeoutMs ?? 300_000,
  });
  if (!response.ok) {
    throw new ToolError(describeStatus(response, path));
  }
  return readResponseBytes(response, MAX_REGISTRY_BYTES, `registry response for ${path}`);
}
