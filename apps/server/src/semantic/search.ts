import { config } from "../config";
import { embed } from "./embeddings";
import { recovered, reportFailure, SemanticError } from "./errors";
import { collectionName, nearestItems, type Filter } from "./qdrant";

/**
 * Who may see an item, as Qdrant can filter it before PostgreSQL checks
 * again: items for everyone, and items for any of a person's keys or for
 * all of a service token's audience keys.
 */
export type Audience = { anyOf: string[] } | { allOf: string[] };

function filterOf(sourceId: string, audience: Audience): Filter {
  const forEveryone = { key: "visibility", match: { value: "all" } };
  const keys = "anyOf" in audience ? audience.anyOf : audience.allOf;
  const forGroups =
    keys.length === 0
      ? null
      : "anyOf" in audience
        ? { key: "groups", match: { any: keys } }
        : { must: keys.map((key) => ({ key: "groups", match: { value: key } })) };
  return {
    must: [{ key: "source_id", match: { value: sourceId } }],
    should: forGroups ? [forEveryone, forGroups] : [forEveryone],
  };
}

/** A semantic match: an item and the number of its nearest passage. */
export type Match = { itemId: string; passage: number; score: number };

/**
 * The items of a source nearest in meaning to `query`, best first, each
 * once. None when semantic search is off, and none (logged) when Qdrant or
 * the embedding service fails: search goes on with full-text search alone.
 * The caller still checks every item in PostgreSQL.
 */
export async function semanticMatches(
  sourceId: string,
  query: string,
  limit: number,
  audience: Audience,
  signal: AbortSignal,
): Promise<Match[]> {
  const semantic = config().semantic;
  if (!semantic || query.trim() === "") return [];
  // Embedding and Qdrant together get half of a source's time, so the
  // full-text results never wait past the source's deadline.
  const ms = Math.min(5_000, config().SOURCE_TIMEOUT_SECONDS * 500);
  const within = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  try {
    const [vector] = await embed(semantic, [query], within, ms);
    const matches = await nearestItems(
      semantic,
      collectionName(semantic.model),
      { vector: vector!, filter: filterOf(sourceId, audience), limit, minScore: semantic.minScore },
      within,
      ms,
    );
    recovered("semantic-search");
    return matches;
  } catch (error) {
    if (!(error instanceof SemanticError)) throw error;
    reportFailure("semantic-search", error);
    return [];
  }
}

/** Reciprocal rank fusion's constant: how much the first places count more than the next. */
const RRF_K = 60;

/**
 * One list from the full-text and the semantic results. Precise full-text
 * results (an exact reference, or every word of the query) come first, in
 * their order: semantic neighbours do not push past them. The rest are
 * ranked by reciprocal rank fusion: an item found both ways comes first,
 * and a list's first places count most. Without semantic results, the
 * full-text order stays as it is.
 */
export function fuse<T>(
  fullText: T[],
  semantic: T[],
  keyOf: (result: T) => string,
  precise: (result: T) => boolean,
  limit: number,
): T[] {
  if (semantic.length === 0) return fullText.slice(0, limit);
  const entries = new Map<string, { result: T; precise: boolean; score: number; first: number }>();
  const add = (list: T[], offset: number, fromFullText: boolean) => {
    list.forEach((result, rank) => {
      const key = keyOf(result);
      const entry = entries.get(key);
      const score = 1 / (RRF_K + rank + 1);
      if (entry) entry.score += score;
      else
        entries.set(key, { result, precise: fromFullText && precise(result), score, first: offset + rank });
    });
  };
  add(fullText, 0, true);
  add(semantic, fullText.length, false);
  return [...entries.values()]
    .sort((a, b) =>
      a.precise || b.precise
        ? Number(b.precise) - Number(a.precise) || a.first - b.first
        : b.score - a.score || a.first - b.first,
    )
    .slice(0, limit)
    .map((entry) => entry.result);
}
