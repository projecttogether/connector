import { createHash } from "node:crypto";
import { z } from "zod";
import type { SemanticConfig } from "../config";
import { SemanticError } from "./errors";
import { requestJson } from "./http";

/*
 * The few calls of Qdrant's REST API that semantic search needs. A point is
 * one passage of an item: its vector, and as payload only the item's and
 * source's IDs, the passage's number and who may see the item. Texts stay
 * in PostgreSQL.
 */

export type PointPayload = {
  item_id: string;
  source_id: string;
  passage: number;
  visibility: string;
  groups: string[];
};

export type Point = { id: string; vector: number[]; payload: PointPayload };

/** A Qdrant filter: conditions that must all, or of which one must, hold. */
export type Filter = { must?: Condition[]; should?: Condition[] };
type Condition =
  | { key: string; match: { value: string } | { any: string[] } }
  | { key: string; range: { gte: number } }
  | Filter;

/** The collection of a model: a new model gets a new collection. */
export function collectionName(model: string): string {
  const slug = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  const hash = createHash("sha256").update(model).digest("hex").slice(0, 8);
  return `connector_${slug}_${hash}`;
}

/** A point's ID: the same for the same passage of the same item, so writing it again replaces it. */
export function pointId(itemId: string, passage: number): string {
  const hex = createHash("sha256").update(`${itemId}:${passage}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const envelope = z.object({ result: z.unknown() });

async function call<T extends z.ZodType>(
  semantic: SemanticConfig,
  method: string,
  path: string,
  body: unknown,
  result: T,
  signal: AbortSignal,
  timeoutMs = 30_000,
): Promise<z.infer<T>> {
  const answer = envelope.safeParse(
    await requestJson(
      "Qdrant",
      `${semantic.qdrantUrl}${path}`,
      {
        method,
        body,
        headers: semantic.qdrantApiKey ? { "api-key": semantic.qdrantApiKey } : {},
      },
      signal,
      timeoutMs,
    ),
  );
  const parsed = answer.success ? result.safeParse(answer.data.result) : null;
  if (!parsed?.success) throw new SemanticError("Qdrant sent an answer Connector does not understand");
  return parsed.data as z.infer<T>;
}

const collectionPath = (name: string) => `/collections/${encodeURIComponent(name)}`;

export async function collectionExists(semantic: SemanticConfig, name: string, signal: AbortSignal) {
  const result = await call(
    semantic,
    "GET",
    `${collectionPath(name)}/exists`,
    undefined,
    z.object({ exists: z.boolean() }),
    signal,
  );
  return result.exists;
}

/** Removes a collection; nothing happens when there is none. */
export async function deleteCollection(semantic: SemanticConfig, name: string, signal: AbortSignal) {
  if (!(await collectionExists(semantic, name, signal))) return;
  await call(semantic, "DELETE", collectionPath(name), undefined, z.unknown(), signal, 120_000);
}

/** A collection for vectors of `size` (cosine similarity), with the payload indexes that filters use. */
export async function createCollection(
  semantic: SemanticConfig,
  name: string,
  size: number,
  signal: AbortSignal,
) {
  await call(
    semantic,
    "PUT",
    collectionPath(name),
    { vectors: { size, distance: "Cosine" } },
    z.unknown(),
    signal,
    120_000,
  );
  const fields = {
    item_id: "keyword",
    source_id: "keyword",
    visibility: "keyword",
    groups: "keyword",
    passage: "integer",
  };
  for (const [field, schema] of Object.entries(fields)) {
    await call(
      semantic,
      "PUT",
      `${collectionPath(name)}/index?wait=true`,
      { field_name: field, field_schema: schema },
      z.unknown(),
      signal,
      120_000,
    );
  }
}

export async function upsertPoints(
  semantic: SemanticConfig,
  name: string,
  points: Point[],
  signal: AbortSignal,
) {
  if (points.length === 0) return;
  await call(
    semantic,
    "PUT",
    `${collectionPath(name)}/points?wait=true`,
    { points },
    z.unknown(),
    signal,
    120_000,
  );
}

export async function deletePoints(
  semantic: SemanticConfig,
  name: string,
  filter: Filter,
  signal: AbortSignal,
) {
  await call(
    semantic,
    "POST",
    `${collectionPath(name)}/points/delete?wait=true`,
    { filter },
    z.unknown(),
    signal,
    120_000,
  );
}

export async function countPoints(
  semantic: SemanticConfig,
  name: string,
  filter: Filter,
  signal: AbortSignal,
) {
  const result = await call(
    semantic,
    "POST",
    `${collectionPath(name)}/points/count`,
    { filter, exact: true },
    z.object({ count: z.number() }),
    signal,
  );
  return result.count;
}

const groupsSchema = z.object({
  groups: z.array(
    z.object({
      id: z.union([z.string(), z.number()]),
      hits: z.array(
        z.object({ score: z.number(), payload: z.object({ passage: z.number().int() }).nullish() }),
      ),
    }),
  ),
});

/**
 * The items nearest to `vector`, each once by its nearest passage, best
 * first. A missing collection (the worker has not made it yet) has none.
 */
export async function nearestItems(
  semantic: SemanticConfig,
  name: string,
  query: { vector: number[]; filter: Filter; limit: number; minScore: number },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ itemId: string; passage: number; score: number }[]> {
  let result: z.infer<typeof groupsSchema>;
  try {
    result = await call(
      semantic,
      "POST",
      `${collectionPath(name)}/points/query/groups`,
      {
        query: query.vector,
        filter: query.filter,
        group_by: "item_id",
        group_size: 1,
        limit: query.limit,
        with_payload: ["passage"],
        ...(query.minScore > 0 ? { score_threshold: query.minScore } : {}),
      },
      groupsSchema,
      signal,
      timeoutMs,
    );
  } catch (error) {
    if (error instanceof SemanticError && error.status === 404) return [];
    throw error;
  }
  // Item IDs are UUIDs; anything else (a point Connector did not write) is left out.
  return result.groups.flatMap((group) => {
    const hit = group.hits[0];
    const itemId = String(group.id);
    return hit && UUID.test(itemId) ? [{ itemId, passage: hit.payload?.passage ?? 0, score: hit.score }] : [];
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
