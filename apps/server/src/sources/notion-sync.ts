import { setTimeout as sleep } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { MAX_SHARED_NOTION_DATABASES, notionIdOf } from "@connector/shared/api/sources";
import { config } from "../config";
import type { Db } from "../db/client";
import { sources } from "../db/schema";
import { logger } from "../logger";
import { recordSync } from "./health";
import { removeItems, storedItems, upsertItem, type IndexedItem } from "./index-store";
import {
  fewNames,
  fieldsOf,
  LAST_EDITED_FIRST,
  markdownSchema,
  notion,
  notionConfig,
  pagesOf,
  pageStatus,
  pageText,
  pageTitle,
  pageUrl,
  queryTable,
  readSharedTables,
  readTables,
  tableUrl,
  valueText,
  type NotionConfig,
  type Page,
  type Table,
} from "./notion";
import { secretOf, secretState } from "./service";
import { SourceError, type AdapterContext, type SourceRow } from "./types";
import { administerSource, SYNC_MS } from "./use";

/*
 * Notion's sync (docs/sources.md, Notion): Notion's API cannot search the
 * text of pages, so the worker reads each Notion source into the index
 * every NOTION_SYNC_MINUTES, and at once after a change to the source. A
 * sync lists every page of the source's databases (the last edited first),
 * reads the content of the pages that are new or changed since the last
 * sync, and removes what Notion no longer has: pages it no longer lists in
 * a database it listed in full, and the pages and tables of databases the
 * source no longer covers or Notion no longer has. Each page is stored on
 * its own, so a sync cut short (a deploy, its time) loses nothing; the
 * next run goes on where it stopped. When the worker stops, a sync ends at
 * its next request and records nothing.
 */

/**
 * Pauses of a sync. Notion allows about three requests a second per
 * integration: a sync sends two, one after another, and leaves the rest to
 * people's and agents' reads; a request Notion limited, or that failed on
 * the way, is tried again after the pauses of `retryAfterMs`.
 */
const timing = { spacingMs: 500, retryAfterMs: [2_000, 10_000] };

/** Tests only: shorter pauses. */
export function setSyncTimingForTests(value: Partial<typeof timing>) {
  Object.assign(timing, value);
}

/** How long one request of a sync may take. */
const REQUEST_MS = 30_000;

/** Pages Connector keeps of a source: the last edited first. */
export const MAX_NOTION_PAGES = 10_000;

/** Pages that fail one after another before a sync stops reading: Notion is in trouble. */
const MAX_FAILED_PAGES = 3;

/**
 * Notion gives edit times to the minute: a page read within this long of
 * its edit may have changed again in that minute, so the next sync reads it
 * again.
 */
const SETTLE_MS = 2 * 60_000;

/** How long one run of the job starts syncs; a run longer than that ends after its current source. */
const RUN_MS = 10 * 60_000;

/** The worker stopped: the sync ends without recording anything. */
const STOPPED = new SourceError("Connector stopped reading Notion");

/**
 * Requests of one sync: one after another, apart, each with its own time,
 * tried again when limited; `stop` ends the one under way.
 */
function requests(context: AdapterContext, stop: AbortSignal) {
  let next = 0;
  const signal = AbortSignal.any([context.signal, stop]);
  return async function request<T>(call: (context: AdapterContext) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const wait = next - Date.now();
      if (wait > 0) await sleep(wait, undefined, { signal }).catch(() => undefined);
      if (stop.aborted) throw STOPPED;
      next = Date.now() + timing.spacingMs;
      try {
        return await call({ ...context, signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) });
      } catch (error) {
        if (stop.aborted) throw STOPPED;
        const pause = timing.retryAfterMs[attempt];
        // Refused, missing or invalid stays so: only limits and failures on the way are tried again.
        if (!(error instanceof SourceError) || error.kind !== "failed" || pause === undefined) throw error;
        if (context.signal.aborted) throw error;
        next = Date.now() + pause;
      }
    }
  };
}

const textOf = (value: unknown) => (typeof value === "string" ? value : null);

/** The page's text properties, for results: what the page says about itself in a few words. */
function summaryOf(page: Page): string {
  return Object.values(page.properties)
    .filter((property) => property.type === "rich_text")
    .map(valueText)
    .filter((text): text is string => Boolean(text))
    .join(" · ")
    .replace(/\s+/g, " ")
    .slice(0, 1000);
}

const dateOf = (value: string | null | undefined) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};

/** A page as the index keeps it: its title, properties and content, and its table. */
export function notionPageItem(
  page: Page,
  table: Table,
  settings: NotionConfig,
  content: { markdown: string; truncated?: boolean } | null,
): IndexedItem {
  return {
    externalId: notionIdOf(page.id) ?? page.id,
    type: "page",
    ref: null,
    title: pageTitle(page),
    url: pageUrl(page, settings),
    summary: summaryOf(page),
    body: pageText(page, content),
    status: pageStatus(page),
    inForce: null,
    metadata: { database: table.name, databaseId: table.databaseId, tableId: table.id },
    related: [],
    visibility: "all",
    visibilityGroups: [],
    occurredAt: null,
    changedAt: dateOf(page.last_edited_time),
  };
}

/**
 * A table as the index keeps it: found by its name only (every table has a
 * field "Name"); its fields go along for the result's text.
 */
export function notionTableItem(table: Table, settings: NotionConfig): IndexedItem {
  return {
    externalId: notionIdOf(table.id) ?? table.id,
    type: "database",
    ref: null,
    title: table.name,
    url: tableUrl(table, settings),
    summary: "",
    body: "",
    status: null,
    inForce: null,
    // Objects, not text: the index searches only the text of facts.
    metadata: {
      databaseId: table.databaseId,
      fields: fieldsOf(table).map((field) => ({ name: field.name })),
    },
    related: [],
    visibility: "all",
    visibilityGroups: [],
    occurredAt: null,
    changedAt: dateOf(table.edited),
  };
}

type Stored = Awaited<ReturnType<typeof storedItems>>[number];

/** Whether a page must be read: new, edited, moved, its table renamed, or read too soon after its edit. */
export function needsRead(stored: Stored | undefined, page: Page, table: Table): boolean {
  if (!stored) return true;
  const edited = dateOf(page.last_edited_time)?.getTime();
  if (edited === undefined || stored.changedAt?.getTime() !== edited) return true;
  const { metadata } = stored;
  if (metadata.tableId !== table.id || metadata.databaseId !== table.databaseId) return true;
  if (metadata.database !== table.name) return true;
  return stored.storedAt.getTime() < edited + SETTLE_MS;
}

export type SyncResult = {
  /** Every page was looked at; false when the sync's time ran out or Notion stopped answering. */
  complete: boolean;
  /** The worker stopped (a deploy): nothing is recorded, the next run goes on. */
  stopped: boolean;
  /** Pages Notion lists in the source's databases. */
  pages: number;
  /** Pages read now (new or changed). */
  read: number;
  /** Pages still to read. */
  left: number;
  /** Pages and tables removed. */
  removed: number;
  names: string[];
  /** More databases are shared than Connector reads. */
  more: boolean;
  /** More pages than MAX_NOTION_PAGES. */
  capped: boolean;
  /** The first thing that failed: a database, a list of pages or a page. */
  failure: SourceError | null;
};

/**
 * One sync of a Notion source into the index; stops reading pages at
 * `deadline`, and ends at once when `stop` aborts.
 */
export async function syncNotion(
  context: AdapterContext,
  deadline: number,
  stop: AbortSignal = new AbortController().signal,
): Promise<SyncResult> {
  try {
    return await readNotion(context, deadline, stop);
  } catch (error) {
    if (error !== STOPPED) throw error;
    return {
      complete: false,
      stopped: true,
      pages: 0,
      read: 0,
      left: 0,
      removed: 0,
      names: [],
      more: false,
      capped: false,
      failure: null,
    };
  }
}

async function readNotion(context: AdapterContext, deadline: number, stop: AbortSignal): Promise<SyncResult> {
  const settings = notionConfig(context);
  const request = requests(context, stop);
  const { db, source } = context;
  const named = new Set(settings.databases.map((database) => database.id));
  const tables: Table[] = [];
  /** Databases whose tables and pages Notion listed in full: what Connector has beyond that goes. */
  const complete = new Set<string>();
  /** Databases Notion says it does not have (any more): what Connector has of them goes. */
  const missing = new Set<string>();
  let failure: SourceError | null = null;
  const failed = (error: unknown) => {
    if (!(error instanceof SourceError) || error === STOPPED) throw error;
    failure ??= error;
  };

  for (const database of settings.databases) {
    try {
      tables.push(...(await request((context) => readTables(context, database))));
      complete.add(database.id);
    } catch (error) {
      failed(error);
      if (error instanceof SourceError && error.kind === "not_found") missing.add(database.id);
    }
  }
  let sharedListed = false;
  let more = false;
  if (settings.allShared) {
    try {
      const shared = await request((context) => readSharedTables(context, settings.sharedAuthority));
      sharedListed = true;
      more = shared.more;
      // A named database keeps its own level.
      for (const table of shared.tables.filter((table) => !named.has(table.databaseId))) {
        tables.push(table);
        complete.add(table.databaseId);
      }
    } catch (error) {
      failed(error);
    }
  }

  // Every page of the tables, the last edited first.
  const listed = new Map<string, { page: Page; table: Table }>();
  let capped = false;
  for (const table of tables) {
    if (capped) {
      complete.delete(table.databaseId);
      continue;
    }
    let cursor: string | null | undefined;
    try {
      do {
        const after = cursor;
        const list = await request((context) =>
          queryTable(context, table, {
            sorts: LAST_EDITED_FIRST,
            page_size: 100,
            ...(after ? { start_cursor: after } : {}),
          }),
        );
        for (const page of pagesOf(list, table)) {
          if (listed.size >= MAX_NOTION_PAGES) {
            capped = true;
            break;
          }
          const id = notionIdOf(page.id) ?? page.id;
          if (!listed.has(id)) listed.set(id, { page, table });
        }
        cursor = list.has_more && !capped ? list.next_cursor : null;
      } while (cursor);
      if (capped) complete.delete(table.databaseId);
    } catch (error) {
      failed(error);
      complete.delete(table.databaseId);
    }
  }

  // What Notion no longer has, or the source no longer covers.
  const stored = await storedItems(db, source.id);
  const tableIds = new Set(tables.map((table) => notionIdOf(table.id) ?? table.id));
  const gone = stored.filter((item) => {
    if (item.type === "page" ? listed.has(item.externalId) : tableIds.has(item.externalId)) return false;
    const databaseId = textOf(item.metadata.databaseId);
    if (!databaseId || complete.has(databaseId) || missing.has(databaseId)) return true;
    // A named database that did not answer keeps its pages until it does.
    if (named.has(databaseId)) return false;
    // A shared database: gone when shared databases are off, or Notion no longer shares it.
    return !settings.allShared || (sharedListed && !tables.some((table) => table.databaseId === databaseId));
  });
  const removed = await removeItems(
    db,
    source.id,
    gone.map((item) => item.externalId),
  );
  if (tables.length === 0) {
    throw (
      failure ??
      new SourceError(
        settings.allShared
          ? "Notion shares no databases with the integration: share them with it in Notion"
          : "Notion's databases have no tables to search",
      )
    );
  }

  for (const table of tables) await upsertItem(db, source.id, notionTableItem(table, settings));

  // The pages that are new or changed, the last edited first.
  const known = new Map(stored.filter((item) => item.type === "page").map((item) => [item.externalId, item]));
  const changed = [...listed].filter(([id, { page, table }]) => needsRead(known.get(id), page, table));
  let read = 0;
  let skipped = 0;
  let failedInRow = 0;
  let stopped = false;
  for (const [, { page, table }] of changed) {
    if (Date.now() >= deadline || failedInRow >= MAX_FAILED_PAGES) {
      stopped = true;
      break;
    }
    let content: { markdown: string; truncated?: boolean } | null;
    try {
      // v2: plain Markdown (tables as GFM); v1 is deprecated.
      content = await request((context) =>
        notion(context, `pages/${encodeURIComponent(page.id)}/markdown?markdown_version=v2`, markdownSchema),
      );
    } catch (error) {
      if (!(error instanceof SourceError) || error === STOPPED || error.kind === "refused") throw error;
      if (error.kind === "failed") {
        // Tried again already: the next sync tries once more.
        failed(error);
        failedInRow += 1;
        skipped += 1;
        continue;
      }
      // A page without content Notion can render keeps its properties.
      content = null;
    }
    failedInRow = 0;
    await upsertItem(db, source.id, notionPageItem(page, table, settings, content));
    read += 1;
  }
  return {
    complete: !stopped,
    stopped: false,
    pages: listed.size,
    read,
    left: changed.length - read - skipped,
    removed,
    names: [...new Set(tables.map((table) => table.name))],
    more,
    capped,
    failure,
  };
}

const pages = (count: number) => (count === 1 ? "1 page" : `${count.toLocaleString("en-US")} pages`);

/** What a sync's status says. */
export function syncMessage(result: SyncResult): string {
  if (!result.complete) {
    return `Reading Notion: ${(result.pages - result.left).toLocaleString("en-US")} of ${pages(result.pages)} so far`;
  }
  const notes = [
    result.more
      ? `More than ${MAX_SHARED_NOTION_DATABASES} databases are shared with the integration: Connector reads the ${MAX_SHARED_NOTION_DATABASES} edited last`
      : null,
    result.capped
      ? `More than ${pages(MAX_NOTION_PAGES)}: Connector keeps the ${MAX_NOTION_PAGES.toLocaleString("en-US")} edited last`
      : null,
  ].filter(Boolean);
  return [`Read ${pages(result.pages)} of ${fewNames(result.names)}`, ...notes].join(". ");
}

/** Sources whose last sync failed, and when: they wait NOTION_SYNC_MINUTES, unless their settings change. */
const failedAt = new Map<string, number>();

/** Due: never read in full, its settings changed since, or its last sync is NOTION_SYNC_MINUTES old. */
export function syncDue(row: SourceRow, now: number): boolean {
  const last = Math.max(row.lastDeliveryAt?.getTime() ?? 0, failedAt.get(row.id) ?? 0);
  return row.updatedAt.getTime() > last || now - last >= config().NOTION_SYNC_MINUTES * 60_000;
}

const hasSecret = (row: SourceRow) => {
  if (secretState(row) !== "ok") return false;
  const secret = secretOf(row).integrationSecret;
  return typeof secret === "string" && secret !== "";
};

/** One sync of a source, as Connector itself, and its status. */
export async function syncSource(db: Db, row: SourceRow, stop?: AbortSignal): Promise<void> {
  const started = new Date();
  const use = await administerSource(
    db,
    row,
    (_adapter, context) => syncNotion(context, started.getTime() + SYNC_MS, stop),
    "sync",
  );
  if (!use.ok) {
    failedAt.set(row.id, Date.now());
    await recordSync(db, row.id, { ok: false, message: use.error.message, readAt: null });
    return;
  }
  const result = use.value;
  logger.info(
    {
      sourceId: row.id,
      pages: result.pages,
      read: result.read,
      left: result.left,
      removed: result.removed,
      ms: Date.now() - started.getTime(),
    },
    result.stopped ? "notion sync stopped" : "notion sync",
  );
  if (result.stopped) return;
  if (result.failure) failedAt.set(row.id, Date.now());
  else failedAt.delete(row.id);
  await recordSync(db, row.id, {
    ok: !result.failure,
    message: result.failure?.message ?? syncMessage(result),
    // A change to the source while it read counts as after: the next run reads again.
    readAt: result.complete ? started : null,
  });
}

/**
 * The worker's job (every minute): syncs the Notion sources that are due,
 * the longest waiting first, one after another, so that they share
 * Notion's limit; a run starts syncs for RUN_MS. `stop` (the worker
 * stopping) ends it at the next request.
 */
export async function syncNotionSources(db: Db, stop?: AbortSignal): Promise<number> {
  const until = Date.now() + RUN_MS;
  const rows = await db
    .select()
    .from(sources)
    .where(and(eq(sources.kind, "notion"), eq(sources.enabled, true)));
  const due = rows
    .filter((row) => hasSecret(row) && syncDue(row, Date.now()))
    .sort((a, b) => (a.lastDeliveryAt?.getTime() ?? 0) - (b.lastDeliveryAt?.getTime() ?? 0));
  let synced = 0;
  for (const row of due) {
    if (Date.now() >= until || stop?.aborted) break;
    await syncSource(db, row, stop);
    synced += 1;
  }
  return synced;
}
