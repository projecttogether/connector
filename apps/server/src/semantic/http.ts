import { SemanticError } from "./errors";

/** Largest answer read from Qdrant or the embedding service. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

/**
 * A JSON request to Qdrant or the embedding service, within the caller's
 * signal and `timeoutMs`, without redirects. Failures are `SemanticError`s
 * in Connector's words; the service's answer is not quoted.
 */
export async function requestJson(
  service: "Qdrant" | "The embedding service",
  url: string,
  init: { method: string; body?: unknown; headers?: Record<string, string> },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new SemanticError(
      name === "TimeoutError" || name === "AbortError"
        ? `${service} took too long`
        : `${service} is unreachable`,
    );
  }
  let text: string;
  try {
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_ANSWER_BYTES) throw new Error("too large");
    text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) throw new Error("too large");
  } catch {
    throw new SemanticError(`${service} sent no usable answer`, response.status);
  }
  if (!response.ok) throw new SemanticError(`${service} answered ${response.status}`, response.status);
  try {
    return text === "" ? null : (JSON.parse(text) as unknown);
  } catch {
    throw new SemanticError(`${service} sent an answer Connector does not understand`, response.status);
  }
}
