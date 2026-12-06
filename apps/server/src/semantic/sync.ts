import { createHash } from "node:crypto";
import { asc, inArray, sql } from "drizzle-orm";
import { config, type SemanticConfig } from "../config";
import { deleteSetting, getSetting, putSetting } from "../core/settings";
import type { Db } from "../db/client";
import { items, vectorRemovals } from "../db/schema";
import { logger } from "../logger";
import { embed } from "./embeddings";
import { recovered, reportFailure, SemanticError } from "./errors";
import { PASSAGES_VERSION, embeddingText, passagesOf } from "./passages";
import {
  collectionExists,
  collectionName,
  createCollection,
  deleteCollection,
  deletePoints,
  pointId,
  upsertPoints,
  type Point,
} from "./qdrant";

/*
 * Keeps Qdrant in step with the index (docs/architecture.md, "Semantic
 * search"). PostgreSQL stays the record: an item is due while its
 * `vectors_updated_at` differs from its `updated_at`, and removed items
 * wait in `vector_removals` (a trigger notes them in the same
 * transaction). Each item is marked done only after Qdrant has its
 * vectors, so a run cut short by a restart just leaves the rest due.
 */

/** Items embedded per round. */
const ROUND = 16;
/** A run stops after this long; the next one goes on. */
const RUN_MS = 10 * 60_000;

type Due = {
  id: string;
  sourceId: string;
  ref: string | null;
  title: string;
  summary: string;
  body: string;
  visibility: string;
  visibilityGroups: string[];
  vectorsHash: string | null;
  /** `updated_at` as PostgreSQL writes it (microseconds), to compare exactly. */
  seen: string;
};

/**
 * The collection is trusted only when the settings say the worker made it
 * for this model and Qdrant still has it; otherwise it starts over: a new
 * collection, every item due again.
 */
async function collectionFor(db: Db, semantic: SemanticConfig, signal: AbortSignal): Promise<string> {
  const name = collectionName(semantic.model);
  const stored = await getSetting(db, "semantic");
  if (stored?.collection === name && (await collectionExists(semantic, name, signal))) {
    // On again after a pause: the removals and changes noted meanwhile follow.
    if (stored.offSince !== undefined) {
      await putSetting(db, "semantic", { collection: name, model: semantic.model, size: stored.size });
    }
    return name;
  }
  const [probe] = await embed(semantic, ["Connector"], signal);
  // Every item due again before Qdrant changes: a run cut short after the
  // new collection exists still leaves them due.
  await db.delete(vectorRemovals);
  await db.update(items).set({ vectorsUpdatedAt: null, vectorsHash: null });
  if (typeof stored?.collection === "string" && stored.collection !== name) {
    await deleteCollection(semantic, stored.collection, signal);
  }
  // Not trusted until it is made whole (with its payload indexes).
  if (stored) await deleteSetting(db, "semantic");
  await deleteCollection(semantic, name, signal);
  await createCollection(semantic, name, probe!.length, signal);
  await putSetting(db, "semantic", { collection: name, model: semantic.model, size: probe!.length });
  logger.info({ collection: name, size: probe!.length }, "semantic index created");
  return name;
}

/** Removes the vectors of removed items. */
async function removeVectors(db: Db, semantic: SemanticConfig, collection: string, signal: AbortSignal) {
  let removed = 0;
  for (;;) {
    const rows = await db
      .select({ itemId: vectorRemovals.itemId })
      .from(vectorRemovals)
      .orderBy(asc(vectorRemovals.createdAt))
      .limit(500);
    if (rows.length === 0) return removed;
    const ids = rows.map((row) => row.itemId);
    await deletePoints(semantic, collection, { must: [{ key: "item_id", match: { any: ids } }] }, signal);
    await db.delete(vectorRemovals).where(inArray(vectorRemovals.itemId, ids));
    removed += ids.length;
  }
}

function hashOf(semantic: SemanticConfig, item: Due, texts: string[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        semantic.model,
        PASSAGES_VERSION,
        item.sourceId,
        item.visibility,
        [...item.visibilityGroups].sort(),
        texts,
      ]),
    )
    .digest("hex");
}

/** Marks an item done, unless it changed meanwhile (then it stays due). */
async function markDone(db: Db, item: Due, hash: string) {
  await db
    .update(items)
    .set({ vectorsUpdatedAt: sql`${items.updatedAt}`, vectorsHash: hash })
    .where(sql`${items.id} = ${item.id} and ${items.updatedAt} = ${item.seen}::timestamptz`);
}

async function dueItems(db: Db): Promise<Due[]> {
  return db
    .select({
      id: items.id,
      sourceId: items.sourceId,
      ref: items.ref,
      title: items.title,
      summary: items.summary,
      body: items.body,
      visibility: items.visibility,
      visibilityGroups: items.visibilityGroups,
      vectorsHash: items.vectorsHash,
      seen: sql<string>`${items.updatedAt}::text`,
    })
    .from(items)
    .where(sql`${items.vectorsUpdatedAt} is distinct from ${items.updatedAt}`)
    .orderBy(asc(items.updatedAt))
    .limit(ROUND);
}

/** Embeds the due items one round at a time; returns how many were embedded and how many were unchanged. */
async function embedDue(db: Db, semantic: SemanticConfig, collection: string, signal: AbortSignal) {
  const started = Date.now();
  let embedded = 0;
  let unchanged = 0;
  while (!signal.aborted && Date.now() - started < RUN_MS) {
    const due = await dueItems(db);
    if (due.length === 0) break;
    const work: { item: Due; texts: string[]; hash: string }[] = [];
    for (const item of due) {
      const texts = passagesOf(item).map((passage) => embeddingText(item, passage));
      const hash = hashOf(semantic, item, texts);
      if (hash === item.vectorsHash) {
        await markDone(db, item, hash);
        unchanged += 1;
      } else {
        work.push({ item, texts, hash });
      }
    }
    if (work.length === 0) continue;
    // Qdrant is about to change: the stored hash no longer says what it holds
    // until `markDone` (an item sent back to its old text meanwhile is embedded again).
    await db
      .update(items)
      .set({ vectorsHash: null })
      .where(
        inArray(
          items.id,
          work.map((entry) => entry.item.id),
        ),
      );
    const vectors = await embed(
      semantic,
      work.flatMap((entry) => entry.texts),
      signal,
    );
    let next = 0;
    for (const { item, texts, hash } of work) {
      const points: Point[] = texts.map((_, passage) => ({
        id: pointId(item.id, passage),
        vector: vectors[next + passage]!,
        payload: {
          item_id: item.id,
          source_id: item.sourceId,
          passage,
          visibility: item.visibility,
          groups: item.visibilityGroups,
        },
      }));
      next += texts.length;
      await upsertPoints(semantic, collection, points, signal);
      // Passages the item no longer has.
      await deletePoints(
        semantic,
        collection,
        {
          must: [
            { key: "item_id", match: { value: item.id } },
            { key: "passage", range: { gte: texts.length } },
          ],
        },
        signal,
      );
      await markDone(db, item, hash);
      embedded += 1;
    }
  }
  return { embedded, unchanged };
}

/**
 * The worker's job (every minute): removes the vectors of removed items,
 * then embeds the items that are new or changed. A failing Qdrant or
 * embedding service is logged, and the next run goes on where this one
 * stopped.
 */
export async function syncVectors(db: Db, signal: AbortSignal) {
  const semantic = config().semantic;
  if (!semantic) {
    await whileOff(db);
    return;
  }
  try {
    const collection = await collectionFor(db, semantic, signal);
    const removed = await removeVectors(db, semantic, collection, signal);
    const { embedded, unchanged } = await embedDue(db, semantic, collection, signal);
    if (removed + embedded > 0) logger.info({ removed, embedded, unchanged }, "semantic index updated");
    recovered("semantic-sync");
  } catch (error) {
    if (!(error instanceof SemanticError)) throw error;
    reportFailure("semantic-sync", error);
  }
}

/** How long Qdrant's collection stays trusted while semantic search is off. */
const PAUSE_DAYS = 30;

/**
 * Semantic search is off. Never set up: nothing in Qdrant waits for the
 * removals. Off for a while (a deploy without its settings): the removals
 * wait, so turning it on again goes on where it stopped. Off for longer
 * than PAUSE_DAYS: the collection is forgotten (a later start makes a new
 * one) and the removals need not wait.
 */
async function whileOff(db: Db) {
  const stored = await getSetting(db, "semantic");
  if (!stored) {
    await db.delete(vectorRemovals);
    return;
  }
  const offSince = typeof stored.offSince === "string" ? Date.parse(stored.offSince) : Number.NaN;
  if (Number.isNaN(offSince)) {
    await putSetting(db, "semantic", { ...stored, offSince: new Date().toISOString() });
  } else if (Date.now() - offSince > PAUSE_DAYS * 86_400_000) {
    await deleteSetting(db, "semantic");
    await db.delete(vectorRemovals);
  }
}
