export class IntegrationUrlError extends Error {}

/**
 * Builds URLs for administrator-configured integrations. Credentials must only ever be
 * sent to an explicit HTTP(S) origin, rather than accepting URL schemes or embedded
 * credentials that make a misconfiguration difficult to diagnose.
 */
export function buildIntegrationUrl(baseUrl: string, pathname: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new IntegrationUrlError("Integration URL must be a valid HTTP(S) URL.");
  }
  if ((base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password || base.search || base.hash) {
    throw new IntegrationUrlError("Integration URL must be an HTTP(S) URL without credentials, query parameters, or fragments.");
  }
  const trimmedPath = pathname.trim();
  if (trimmedPath.startsWith("//")) throw new IntegrationUrlError("Integration request path must be relative.");
  const relativePath = trimmedPath.replace(/^\/+/, "");
  if (/^[a-z][a-z\d+.-]*:/i.test(relativePath)) throw new IntegrationUrlError("Integration request path must be relative.");
  const url = new URL(relativePath, base.href.endsWith("/") ? base : `${base}/`);
  if (url.origin !== base.origin) throw new IntegrationUrlError("Integration request path must remain on the configured origin.");
  return url;
}

/**
 * An integration's non-OK HTTP response. The status is kept so a caller can tell a
 * record that no longer exists (404) from an integration that is unreachable or failing.
 */
export class IntegrationHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "IntegrationHttpError";
  }
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof IntegrationHttpError && error.status === 404;
}

/**
 * API keys are attached to these requests. Refusing redirects prevents a configured
 * integration from forwarding that credential to a different origin.
 */
export function fetchIntegration(url: URL, options: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, {
    ...options,
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    redirect: "error",
  });
}

/** Includes nested network failures without looping on a circular cause chain. */
export function formatIntegrationError(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  do {
    seen.add(current);
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  } while (current !== undefined && !seen.has(current));
  return messages.join(" <- ");
}

/** An upstream response or parser error can quote a request credential. */
export async function readIntegrationJson<T>(response: Response, integration: string): Promise<T> {
  return response.json().catch(() => {
    throw new Error(`${integration} returned invalid JSON.`);
  }) as Promise<T>;
}
