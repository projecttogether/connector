import { logger } from "../logger";

/**
 * Qdrant or the embedding service did not answer as expected. The message
 * is Connector's own words (the service's answer stays out of it); search
 * goes on without semantic results, the worker tries again later.
 */
export class SemanticError extends Error {
  override name = "SemanticError";
  constructor(
    message: string,
    /** The HTTP status, when the service answered. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const reported = new Map<string, number>();

/**
 * Logs a failure of semantic search at most every 10 minutes per `task`,
 * so a service that is down does not fill the logs; `recovered` logs that
 * it works again.
 */
export function reportFailure(task: string, error: unknown) {
  const last = reported.get(task);
  if (last !== undefined && Date.now() - last < 10 * 60_000) return;
  reported.set(task, Date.now());
  logger.warn(
    {
      task,
      err: error instanceof SemanticError ? { message: error.message, status: error.status } : error,
    },
    "semantic search unavailable",
  );
}

export function recovered(task: string) {
  if (reported.delete(task)) logger.info({ task }, "semantic search available again");
}
