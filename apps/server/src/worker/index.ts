import { writeFile } from "node:fs/promises";
import { config } from "../config";
import { getDb } from "../db/client";
import { logger } from "../logger";
import { monitored } from "../error-reporting";
import { reindexIfLanguagesChanged } from "../sources/index-store";
import { syncDirectory } from "../directory/sync";
import { checkLiveSources } from "../sources/health";
import { syncNotionSources } from "../sources/notion-sync";
import { syncVectors } from "../semantic/sync";
import { pruneExpired } from "./prune";

export type Stop = () => Promise<void>;

/** A repeating job; `hung` tells whether its current run takes far longer than it ever should. */
export type Scheduled = { name: string; stop: Stop; hung: () => boolean };

/**
 * Repeats a job every `minutes`, first after `firstDelayMs`; errors are
 * logged, never thrown. A run longer than `maxRunMinutes` counts as hung.
 * The job's signal aborts when the worker stops: a long job ends early.
 */
export function every(
  schedule: { name: string; minutes: number; firstDelayMs: number; maxRunMinutes: number },
  job: (signal: AbortSignal) => Promise<unknown>,
): Scheduled {
  const { name } = schedule;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let startedAt: number | undefined;
  let stopped = false;
  const stopping = new AbortController();
  const run = () => {
    startedAt = Date.now();
    running = job(stopping.signal)
      .catch((error: unknown) => logger.error({ err: error, task: name }, "scheduled job failed"))
      .finally(() => {
        running = undefined;
        startedAt = undefined;
        if (!stopped) timer = setTimeout(run, schedule.minutes * 60_000);
      });
  };
  timer = setTimeout(run, schedule.firstDelayMs);
  return {
    name,
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      stopping.abort();
      await running;
    },
    hung: () => startedAt !== undefined && Date.now() - startedAt > schedule.maxRunMinutes * 60_000,
  };
}

/**
 * Calls `touch` every 5 seconds while no job hangs, so a health check of the
 * heartbeat file notices a worker whose event loop or jobs are stuck.
 */
export function startHeartbeat(jobs: Scheduled[], touch: () => unknown): () => void {
  let reported = false;
  const beat = () => {
    const hung = jobs.find((job) => job.hung());
    if (hung) {
      if (!reported) logger.error({ task: hung.name }, "scheduled job hangs; heartbeat stopped");
      reported = true;
      return;
    }
    reported = false;
    touch();
  };
  beat();
  const interval = setInterval(beat, 5_000);
  return () => clearInterval(interval);
}

/**
 * The worker: syncs the Keycloak directory (DIRECTORY=keycloak), checks
 * the live sources (SOURCE_CHECK_MINUTES), reads Notion sources into the
 * index (NOTION_SYNC_MINUTES; it looks every minute which are due),
 * keeps Qdrant in step with the index (QDRANT_URL, every minute),
 * rebuilds the index when SEARCH_LANGUAGES changed, and removes
 * what expired (sign-in requests and tokens of connected apps, unfinished
 * account links, old log entries).
 */
export function startWorker(): Stop {
  const settings = config();
  const jobs = [
    every({ name: "search-languages", minutes: 24 * 60, firstDelayMs: 1_000, maxRunMinutes: 4 * 60 }, () =>
      reindexIfLanguagesChanged(getDb()),
    ),
    every({ name: "prune", minutes: 60, firstDelayMs: 60_000, maxRunMinutes: 30 }, () =>
      monitored("connector-prune", { minutes: 60 }, () => pruneExpired(getDb())),
    ),
    // A run starts syncs for 10 minutes, and each may take 12.
    every({ name: "notion-sync", minutes: 1, firstDelayMs: 10_000, maxRunMinutes: 30 }, (signal) =>
      syncNotionSources(getDb(), signal),
    ),
    // A run stops after 10 minutes; the next one goes on.
    every({ name: "semantic-sync", minutes: 1, firstDelayMs: 20_000, maxRunMinutes: 30 }, (signal) =>
      syncVectors(getDb(), signal),
    ),
  ];
  if (settings.SOURCE_CHECK_MINUTES > 0) {
    jobs.push(
      every(
        {
          name: "source-checks",
          minutes: settings.SOURCE_CHECK_MINUTES,
          firstDelayMs: 30_000,
          maxRunMinutes: 10,
        },
        () => checkLiveSources(getDb()),
      ),
    );
  }
  if (settings.DIRECTORY === "keycloak") {
    jobs.push(
      every(
        {
          name: "directory-sync",
          minutes: settings.DIRECTORY_SYNC_MINUTES,
          firstDelayMs: 5_000,
          maxRunMinutes: 30,
        },
        () =>
          monitored("connector-directory-sync", { minutes: settings.DIRECTORY_SYNC_MINUTES }, () =>
            syncDirectory(),
          ),
      ),
    );
  }
  const heartbeat = settings.WORKER_HEARTBEAT_FILE;
  const stopHeartbeat = heartbeat
    ? startHeartbeat(jobs, () => void writeFile(heartbeat, "").catch(() => undefined))
    : undefined;
  logger.info("worker started");
  return async () => {
    stopHeartbeat?.();
    await Promise.all(jobs.map((job) => job.stop()));
  };
}
