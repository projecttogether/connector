import { and, desc, eq, gte, inArray, notInArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { HIGHLIGHT_END, HIGHLIGHT_START } from "@connector/shared/api/search";
import { MAX_ITEM_TEXT, MAX_SNIPPET } from "@connector/shared/limits";
import type { Authority, SourceKind } from "@connector/shared/sources";
import { config } from "../config";
import { getSetting, putSetting } from "../core/settings";
import { logger } from "../logger";
import type { DbOrTx } from "../db/client";
import { items } from "../db/schema";
import type { Principal } from "../auth/principal";
import { normalizeGroup } from "../directory/groups";
import { passagesOf } from "../semantic/passages";
import { fuse, semanticMatches, type Audience } from "../semantic/search";
import {
  SourceError,
  type Adapter,
  type AdapterContext,
  type FetchedItem,
  type Hit,
  type SourceRow,
} from "./types";

/*
 * The index of webhook and synced sources: what Logbook, Library and the IT
 * Knowledge Base sent, and what Connector read from Notion, searchable
 * with PostgreSQL full-text search in SEARCH_LANGUAGES. Each item says who
 * may see it inside its source (`visibility`); service tokens see only
 * items meant for everyone.
 */

export type IndexedItem = {
  externalId: string;
  type: string;
  ref: string | null;
  title: string;
  url: string;
  summary: string;
  body: string;
  status: string | null;
  inForce: boolean | null;
  metadata: Record<string, unknown>;
  related: { ref: string; relation: string }[];
  visibility: "all" | "groups";
  /** `group:<group path>`, `team:<name>` and `kc:<Keycloak group ID>` entries. */
  visibilityGroups: string[];
  occurredAt: Date | null;
  changedAt: Date | null;
};

function searchVector(parts: { text: string; weight: "A" | "B" | "C" }[]): SQL {
  const vectors: SQL[] = [];
  for (const language of config().searchConfigs) {
    for (const part of parts) {
      vectors.push(sql`setweight(to_tsvector(${language}::regconfig, ${part.text}), ${part.weight})`);
    }
  }
  return sql.join(vectors, sql` || `);
}

/** A text in every search configuration, unweighted. */
function textVector(text: SQLWrapper): SQL {
  return sql.join(
    config().searchConfigs.map((language) => sql`to_tsvector(${language}::regconfig, ${text})`),
    sql` || `,
  );
}

function tsQuery(text: string): SQL {
  return sql.join(
    config().searchConfigs.map((language) => sql`websearch_to_tsquery(${language}::regconfig, ${text})`),
    sql` || `,
  );
}

/** Most words of a query that count one by one, after the common ones went. */
const MAX_WORDS = 12;

/** The words of a query (at most 50), without the signs around them; a word with a minus before it does not count. */
export function wordsOf(query: string): string[] {
  const words: string[] = [];
  for (const part of query.split(/\s+/)) {
    if (part.startsWith("-")) continue;
    const word = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").slice(0, 100);
    if (word && !words.some((other) => other.toLowerCase() === word.toLowerCase())) words.push(word);
  }
  return words.slice(0, 50);
}

const textArray = (values: string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/**
 * A quoted phrase or a word left out (`-wifi`) asks for exactly that: no
 * words one by one, and nothing merely near in meaning.
 */
async function asksForExactly(db: DbOrTx, query: string): Promise<boolean> {
  if (query.includes('"')) return true;
  if (!query.includes("-")) return false;
  // Left out as PostgreSQL reads it (`travel (-wifi)`, `travel - wifi`): a `!` outside the quoted words.
  const parsed = await db.execute<{ query: string }>(
    sql`select websearch_to_tsquery('simple', ${query})::text as query`,
  );
  return parsed.rows[0]?.query.replace(/'(?:[^']|'')*'/g, "").includes("!") ?? false;
}

/**
 * The words that narrow a search: those no search language counts as too
 * common ("wie", "the"). The `simple` configuration keeps every word, so
 * without this a question's small words would match almost every item.
 * None for a query with a quoted phrase or a word left out.
 */
async function searchWords(db: DbOrTx, query: string): Promise<string[]> {
  if (await asksForExactly(db, query)) return [];
  const words = wordsOf(query);
  const languages = config().searchConfigs.filter((language) => language !== "simple");
  if (words.length === 0 || languages.length === 0) return words.slice(0, MAX_WORDS);
  const { rows } = await db.execute<{ word: string }>(sql`
    select word from unnest(${textArray(words)}) with ordinality as w(word, n)
    where ${sql.join(
      languages.map((language) => sql`numnode(plainto_tsquery(${language}::regconfig, word)) > 0`),
      sql` and `,
    )}
    order by n`);
  return rows.map((row) => row.word).slice(0, MAX_WORDS);
}

/** One word in every search configuration. */
function wordQuery(word: string): SQL {
  return sql`(${sql.join(
    config().searchConfigs.map((language) => sql`plainto_tsquery(${language}::regconfig, ${word})`),
    sql` || `,
  )})`;
}

/** Title and reference first, then summary and facts, then the whole text. */
function itemVector(item: Pick<IndexedItem, "ref" | "title" | "summary" | "metadata" | "body">): SQL {
  return searchVector([
    { text: `${item.ref ?? ""} ${item.title}`, weight: "A" },
    {
      text: `${item.summary} ${Object.values(item.metadata)
        .flat()
        .filter((value) => typeof value === "string")
        .join(" ")}`,
      weight: "B",
    },
    { text: item.body.slice(0, 200_000), weight: "C" },
  ]);
}

/**
 * Rebuilds the search data of every item when SEARCH_LANGUAGES changed since
 * it was built; one item per statement, so deliveries go on meanwhile.
 */
export async function reindexIfLanguagesChanged(db: DbOrTx) {
  const wanted = config().searchConfigs.join(",");
  const stored = await getSetting(db, "search");
  if (stored?.languages === wanted) return;
  const rows = await db.select({ id: items.id }).from(items);
  for (const { id } of rows) {
    const [row] = await db.select().from(items).where(eq(items.id, id));
    if (row)
      await db
        .update(items)
        .set({ searchVector: itemVector(row) })
        .where(eq(items.id, id));
  }
  await putSetting(db, "search", { languages: wanted });
  if (stored)
    logger.info({ languages: wanted, count: rows.length }, "search index rebuilt for new languages");
}

/** Stores an item as the app sent it, replacing what Connector had. */
export async function upsertItem(db: DbOrTx, sourceId: string, item: IndexedItem) {
  const vector = itemVector(item);
  const values = {
    sourceId,
    externalId: item.externalId,
    type: item.type,
    ref: item.ref,
    title: item.title,
    url: item.url,
    summary: item.summary,
    body: item.body.slice(0, MAX_ITEM_TEXT),
    status: item.status,
    inForce: item.inForce,
    metadata: item.metadata,
    related: item.related,
    visibility: item.visibility,
    visibilityGroups: item.visibilityGroups,
    occurredAt: item.occurredAt,
    changedAt: item.changedAt,
    searchVector: vector,
  };
  await db
    .insert(items)
    .values(values)
    .onConflictDoUpdate({
      target: [items.sourceId, items.externalId],
      set: { ...values, updatedAt: sql`now()` },
    });
}

/** Removes the items of a source that are not in `keep`; returns how many. */
export async function removeItemsExcept(db: DbOrTx, sourceId: string, keep: string[]): Promise<number> {
  const removed = await db
    .delete(items)
    .where(and(eq(items.sourceId, sourceId), notInArray(items.externalId, keep)))
    .returning({ id: items.id });
  return removed.length;
}

/** What Connector holds of a source, to compare with the app: each item's ID, type, change and storage times, and facts. */
export function storedItems(db: DbOrTx, sourceId: string) {
  return db
    .select({
      externalId: items.externalId,
      type: items.type,
      changedAt: items.changedAt,
      storedAt: items.updatedAt,
      metadata: items.metadata,
    })
    .from(items)
    .where(eq(items.sourceId, sourceId));
}

/** Removes the items of a source with these IDs; returns how many. */
export async function removeItems(db: DbOrTx, sourceId: string, externalIds: string[]): Promise<number> {
  let removed = 0;
  for (let start = 0; start < externalIds.length; start += 1000) {
    const rows = await db
      .delete(items)
      .where(
        and(eq(items.sourceId, sourceId), inArray(items.externalId, externalIds.slice(start, start + 1000))),
      )
      .returning({ id: items.id });
    removed += rows.length;
  }
  return removed;
}

/** Items whose fact `key` is one of `values` (e.g. Notion's `databaseId`). */
export function metadataIn(key: string, values: string[]): SQL {
  if (values.length === 0) return sql`false`;
  return sql`(${items.metadata} ->> ${key}) = any(${textArray(values)})`;
}

/** Removes an item; true when Connector had it. */
export async function removeItem(db: DbOrTx, sourceId: string, externalId: string): Promise<boolean> {
  const removed = await db
    .delete(items)
    .where(and(eq(items.sourceId, sourceId), eq(items.externalId, externalId)))
    .returning({ id: items.id });
  return removed.length > 0;
}

/**
 * The visibility keys of a caller: `group:<path>` for each of their groups
 * (exactly that group, not its subgroups), `kc:<id>` for their Keycloak
 * groups, and `team:<name>` for their groups below `teamPrefix`
 * (`/teams/Programs` with the prefix `/teams` is the team "Programs").
 * Service tokens have none.
 */
export function visibilityKeys(principal: Principal, teamPrefix: string | null = null): string[] {
  if (principal.kind === "service") return [];
  const keys = [
    ...principal.groups.map((group) => `group:${normalizeGroup(group)}`),
    ...principal.groupIds.map((id) => `kc:${id}`),
  ];
  const prefix = teamPrefix?.trim().replace(/^\/+|\/+$/g, "");
  if (prefix) {
    for (const group of principal.groups) {
      const name = group.replace(/^\/+|\/+$/g, "");
      if (name.startsWith(`${prefix}/`)) keys.push(`team:${name.slice(prefix.length + 1)}`);
    }
  }
  return keys;
}

/** Items for everyone, and items meant for every one of `keys` (an audience, e.g. a source's access groups). */
function visibleToAll(keys: string[]): SQL {
  if (keys.length === 0) return sql`${items.visibility} = 'all'`;
  return sql`(${items.visibility} = 'all' or ${items.visibilityGroups} @> ${textArray(keys)})`;
}

/** Items for everyone, and items for one of the caller's keys. */
function visible(keys: string[]): SQL {
  if (keys.length === 0) return sql`${items.visibility} = 'all'`;
  return sql`(${items.visibility} = 'all' or ${items.visibilityGroups} && ${textArray(keys)})`;
}

type Row = typeof items.$inferSelect;

/**
 * A result before it becomes a hit: the item, the text to show (null: its
 * summary), and whether full-text search found it precisely (its exact
 * reference, or every word).
 */
type Found = { row: Row; snippet: string | null; precise: boolean };

const iso = (value: Date | null) => (value ? value.toISOString() : null);

function snippetOf(text: string) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SNIPPET ? `${flat.slice(0, MAX_SNIPPET - 1)}…` : flat;
}

/**
 * An index adapter for a webhook or synced kind; `authorityOf` places items
 * in the source order (with the source's settings as they are now);
 * `teamPrefix` reads the team group prefix from the source's settings
 * (Library).
 */
export function indexAdapter(
  kind: SourceKind,
  authorityOf: (row: Row, config: Record<string, unknown>) => Authority,
  options: {
    teamPrefix?: (config: Record<string, unknown>) => string | null;
    /**
     * The source's audience as keys: service tokens also see the items meant
     * for all of them (an item's groups contain every key). Without, they see
     * only items for everyone.
     */
    serviceAudience?: (source: SourceRow) => string[];
    /**
     * The items the source's settings cover now (Notion: its databases), so
     * a change to them applies before the index catches up. Without, all.
     */
    scope?: (context: AdapterContext) => SQL;
    /** The item types recent changes list. Without, all. */
    recentTypes?: string[];
    /** A result's text for items whose own text is not searched (Notion's tables); null: the matching words. */
    snippet?: (row: Row) => string | null;
  } = {},
): Adapter {
  const teamPrefix = (config: Record<string, unknown>) => options.teamPrefix?.(config) ?? null;
  const visibleTo = (context: AdapterContext) => {
    const { principal, source, config } = context;
    const visibility =
      principal.kind === "service"
        ? visibleToAll(options.serviceAudience?.(source) ?? [])
        : visible(visibilityKeys(principal, teamPrefix(config)));
    return options.scope ? sql`(${visibility} and ${options.scope(context)})` : visibility;
  };
  const hit = (row: Row, config: Record<string, unknown>, snippet?: string | null): Hit => ({
    type: row.type,
    externalId: row.externalId,
    title: row.ref ? `${row.ref}: ${row.title}` : row.title,
    url: row.url,
    snippet: options.snippet?.(row) ?? (snippet ? snippetOf(snippet) : snippetOf(row.summary || row.body)),
    authority: authorityOf(row, config),
    date: iso(row.changedAt ?? row.occurredAt),
    status: row.status,
  });

  /*
   * Items with some of the words count too, so that a question finds the
   * items that answer it: an exact reference (`LB-12`) first, then items
   * with every word (or the quoted phrase), then by how many of the words
   * they have, then `ts_rank`.
   */
  const fullTextSearch = async (context: AdapterContext, query: string, limit: number): Promise<Found[]> => {
    const all = sql`(${tsQuery(query)})`;
    const words = await searchWords(context.db, query);
    const any = words.length > 0 ? sql`(${sql.join(words.map(wordQuery), sql` || `)})` : all;
    const matched =
      words.length > 0
        ? sql`(${sql.join(
            words.map((word) => sql`(${items.searchVector} @@ ${wordQuery(word)})::int`),
            sql` + `,
          )})`
        : sql`0`;
    const ref = query.trim().toUpperCase();
    const language = config().searchConfigs[0]!;
    const headline = `StartSel=${HIGHLIGHT_START}, StopSel=${HIGHLIGHT_END}, MaxWords=35, MinWords=12, ShortWord=2, MaxFragments=1, FragmentDelimiter=" … "`;
    const score = sql<number>`(case when upper(coalesce(${items.ref}, '')) = ${ref} then 100 else 0 end)
      + (case when ${items.searchVector} @@ ${all} then 1 else 0 end) + ${matched}
      + ts_rank(${items.searchVector}, ${any})`;
    // The summary, unless only the whole text has the words (an answer deep in a page).
    const inSummary = sql`(${textVector(sql`${items.title} || ' ' || ${items.summary}`)}) @@ ${any}`;
    const inBody = sql`(${textVector(items.body)}) @@ ${any}`;
    const text = sql`case when ${items.summary} = '' or (not ${inSummary} and ${inBody}) then ${items.body} else ${items.summary} end`;
    return context.db
      .select({
        row: items,
        snippet: sql<string | null>`ts_headline(${language}::regconfig, ${text}, ${any}, ${headline})`,
        precise: sql<boolean>`(${items.searchVector} @@ ${all} or upper(coalesce(${items.ref}, '')) = ${ref})`,
      })
      .from(items)
      .where(
        and(
          eq(items.sourceId, context.source.id),
          sql`(${items.searchVector} @@ ${any} or ${items.searchVector} @@ ${all} or upper(coalesce(${items.ref}, '')) = ${ref})`,
          visibleTo(context),
        ),
      )
      .orderBy(desc(score), desc(sql`coalesce(${items.changedAt}, ${items.occurredAt})`))
      .limit(limit);
  };

  /*
   * The items nearest in meaning (semantic/search.ts), checked here like
   * every result, and only as Qdrant has them now (their vectors are of
   * this text); the text shown is the passage that matched.
   */
  const semanticSearch = async (context: AdapterContext, query: string, limit: number): Promise<Found[]> => {
    if (!config().semantic || (await asksForExactly(context.db, query))) return [];
    const { principal, source } = context;
    const audience: Audience =
      principal.kind === "service"
        ? { allOf: options.serviceAudience?.(source) ?? [] }
        : { anyOf: visibilityKeys(principal, teamPrefix(context.config)) };
    const matches = await semanticMatches(source.id, query, limit * 2, audience, context.signal);
    if (matches.length === 0) return [];
    const rows = await context.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sourceId, source.id),
          inArray(
            items.id,
            matches.map((match) => match.itemId),
          ),
          sql`${items.vectorsUpdatedAt} = ${items.updatedAt}`,
          visibleTo(context),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return matches
      .flatMap((match) => {
        const row = byId.get(match.itemId);
        if (!row) return [];
        const passage = passagesOf(row)[match.passage];
        return [{ row, snippet: passage ? passage.replace(/^#{1,6}\s+/gm, "") : null, precise: false }];
      })
      .slice(0, limit);
  };

  return {
    kind,

    async check(context) {
      const [row] = await context.db
        .select({ count: sql<number>`count(*)::int` })
        .from(items)
        .where(eq(items.sourceId, context.source.id));
      const secret = context.secret.webhookSecret;
      if (typeof secret !== "string" || secret === "") {
        throw new SourceError("Set a webhook secret, then the same secret in the app");
      }
      const last = context.source.lastDeliveryAt;
      return last
        ? `${row?.count ?? 0} items; last delivery ${last.toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "Waiting for the first delivery: enter the webhook's URL and secret in the app";
    },

    /*
     * Full-text search, and with QDRANT_URL semantic search, fused into one
     * list (`fuse`): an exact reference (`LB-12`) and items with every word
     * first. An item semantic search found keeps its passage, also when
     * full-text search found it too (the snippet is then the matching words).
     */
    async search(context, query, limit) {
      const [byWords, byMeaning] = await Promise.all([
        fullTextSearch(context, query, limit),
        semanticSearch(context, query, limit),
      ]);
      const passages = new Map(byMeaning.map((found) => [found.row.id, found.snippet]));
      return fuse(
        byWords,
        byMeaning,
        (found) => found.row.id,
        (found) => found.precise,
        limit,
      ).map(({ row, snippet }) => {
        const passage = passages.get(row.id);
        return { ...hit(row, context.config, snippet), ...(passage ? { passage } : {}) };
      });
    },

    async fetch(context, type, externalId) {
      const [row] = await context.db
        .select()
        .from(items)
        .where(
          and(
            eq(items.sourceId, context.source.id),
            eq(items.externalId, externalId),
            eq(items.type, type),
            visibleTo(context),
          ),
        );
      if (!row) return null;
      const refs = row.related.map((relation) => relation.ref);
      const linked =
        refs.length > 0
          ? await context.db
              .select({ ref: items.ref, type: items.type, externalId: items.externalId, title: items.title })
              .from(items)
              .where(and(eq(items.sourceId, context.source.id), inArray(items.ref, refs), visibleTo(context)))
          : [];
      const item: FetchedItem = {
        type: row.type,
        externalId: row.externalId,
        title: row.ref ? `${row.ref}: ${row.title}` : row.title,
        url: row.url,
        authority: authorityOf(row, context.config),
        date: iso(row.changedAt ?? row.occurredAt),
        status: row.status,
        text: row.body,
        metadata: Object.fromEntries(
          Object.entries(row.metadata).filter(
            (entry): entry is [string, string | number | boolean | null | string[]] =>
              entry[1] === null ||
              ["string", "number", "boolean"].includes(typeof entry[1]) ||
              (Array.isArray(entry[1]) && entry[1].every((value) => typeof value === "string")),
          ),
        ),
        related: row.related.map((relation) => {
          const target = linked.find((candidate) => candidate.ref === relation.ref);
          return {
            id: target ? `${context.source.slug}:${target.type}:${target.externalId}` : null,
            title: target ? `${relation.ref}: ${target.title}` : relation.ref,
            relation: relation.relation,
          };
        }),
      };
      return item;
    },

    async recent(context, since, limit) {
      const rows = await context.db
        .select()
        .from(items)
        .where(
          and(
            eq(items.sourceId, context.source.id),
            gte(sql`coalesce(${items.changedAt}, ${items.occurredAt}, ${items.updatedAt})`, since),
            options.recentTypes ? inArray(items.type, options.recentTypes) : undefined,
            visibleTo(context),
          ),
        )
        .orderBy(desc(sql`coalesce(${items.changedAt}, ${items.occurredAt}, ${items.updatedAt})`))
        .limit(limit);
      return rows.map((row) => hit(row, context.config));
    },
  };
}
