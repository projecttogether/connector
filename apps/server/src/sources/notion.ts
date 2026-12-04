import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { MAX_ITEM_TEXT, MAX_SNIPPET } from "@connector/shared/limits";
import {
  MAX_SHARED_NOTION_DATABASES,
  notionConfigSchema,
  notionIdOf,
  type NotionDatabase,
} from "@connector/shared/api/sources";
import {
  ROW_TIMESTAMPS,
  type Field,
  type RowFilter,
  type RowOperator,
  type RowQuery,
} from "@connector/shared/api/search";
import { formatItemId, type Authority, type NotionAuthority } from "@connector/shared/sources";
import { config } from "../config";
import { sourceRequest } from "./http";
import {
  SourceError,
  type Adapter,
  type AdapterContext,
  type FetchedItem,
  type Hit,
  type RowHit,
} from "./types";

/*
 * Notion (live): its API with the secret of an internal integration. The
 * integration reads the pages shared with it; Connector shows only the
 * pages of the source's databases: those it names (`config.databases`),
 * each at the level an admin chose in the source order, and with
 * `allShared` every database shared with the integration (Notion's search,
 * the ones edited last) at `sharedAuthority`. A database holds one or more
 * data sources (its tables), and each table is an item of its own
 * (`database`). Search asks each table for pages whose title or text
 * properties contain every search word (Notion's API cannot search page
 * bodies) and names the tables whose name matches; fetch reads a page as
 * Markdown, or a table with its fields and the pages edited last; rows
 * lists a table's pages, filtered and sorted by its fields.
 */

const APP = "Notion";

/** The API version Connector speaks (Notion-Version header). */
const NOTION_VERSION = "2026-03-11";

/** Search words sent to Notion; each must match. */
const MAX_TERMS = 5;

/** Text properties searched per table, besides the title (Notion allows 100 conditions per group). */
const MAX_TEXT_PROPERTIES = 20;

/** Tables a search names when their name matches, besides the pages it finds. */
const MAX_TABLE_HITS = 3;

/**
 * Pages of Notion's answers read when finding the shared databases (100
 * tables each) and the workspace's people (100 people each).
 */
const MAX_LIST_PAGES = 5;

/**
 * Notion allows about three table queries a second per integration, with
 * short bursts: a search starts three at once and the rest this far apart,
 * or closer, so that all start within half the source's time.
 */
const QUERY_BURST = 3;
const QUERY_SPACING_MS = 350;

/**
 * How long a source's tables (their IDs, names and fields; never pages)
 * and the workspace's people (IDs and names, for filters) are kept in
 * memory. A change to the source starts over.
 */
const MEMORY_TTL_MS = 5 * 60_000;

/** Words too common to narrow a search (English and German). */
const STOP_WORDS = new Set(
  (
    "a an and are as at be by can did do does for from has have how in into is it its of on or our " +
    "that the their this to was we were what when where which who why with you your " +
    "auf aus bei das dem den der des die ein eine einen für ist mit und von was wer wie zu zum zur"
  ).split(" "),
);

export type NotionConfig = z.infer<typeof notionConfigSchema>;

const richTextSchema = z.array(z.object({ plain_text: z.string().optional() })).catch([]);

const databaseSchema = z.object({
  id: z.string(),
  title: richTextSchema.optional(),
  url: z.string().optional(),
  data_sources: z.array(z.object({ id: z.string(), name: z.string().optional() })).default([]),
});

/** A property of a table: its ID, type and the type's settings (e.g. a select's options). */
const propertySchema = z.looseObject({ id: z.string(), name: z.string().optional(), type: z.string() });

const dataSourceSchema = z.object({
  id: z.string(),
  title: richTextSchema.optional(),
  url: z.string().optional(),
  last_edited_time: z.string().optional(),
  in_trash: z.boolean().optional(),
  parent: z.object({ type: z.string(), database_id: z.string().optional() }).optional(),
  properties: z.record(z.string(), propertySchema),
});
type DataSource = z.infer<typeof dataSourceSchema>;

/** A property value: its type, and the value under the type's name. */
const propertyValueSchema = z.looseObject({ type: z.string() });
type PropertyValue = z.infer<typeof propertyValueSchema>;

const pageSchema = z.object({
  object: z.literal("page"),
  id: z.string(),
  url: z.string().optional(),
  last_edited_time: z.string().optional(),
  in_trash: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  parent: z
    .object({
      type: z.string(),
      database_id: z.string().optional(),
      data_source_id: z.string().optional(),
    })
    .optional(),
  properties: z.record(z.string(), propertyValueSchema).default({}),
});
type Page = z.infer<typeof pageSchema>;

/** A list of Notion's: its results and, when there are more, where the next part starts. */
const listSchema = z.object({
  results: z.array(z.unknown()),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullable().optional(),
});
type List = z.infer<typeof listSchema>;

const userSchema = z.object({ id: z.string(), name: z.string().nullable().optional() });

const markdownSchema = z.object({ markdown: z.string(), truncated: z.boolean().optional() });

/** A field of a table: its property ID (null for the times every page has), name, type and options. */
type TableField = Field & { id: string | null };

/** One table (data source) of a database: its pages' level, its fields and the ones that hold text. */
export type Table = {
  id: string;
  databaseId: string;
  /** The database's title, with the table's when the database has several. */
  name: string;
  authority: Authority;
  /** The database or table in Notion, when Notion named it. */
  url: string | null;
  /** When the table last changed, as Notion says. */
  edited: string | null;
  /** Property IDs of the title and of the text properties. */
  title: string | null;
  texts: string[];
  fields: TableField[];
};

export function notionConfig(context: Pick<AdapterContext, "config">): NotionConfig {
  return notionConfigSchema.parse(context.config);
}

function integrationSecret(context: AdapterContext): string {
  const secret = context.secret.integrationSecret;
  if (typeof secret !== "string" || secret === "")
    throw new SourceError("Notion has no integration secret: an admin adds one in Connector");
  return secret;
}

/** A request to Notion's API: GET, or POST with a body. */
function notion<T extends z.ZodType>(
  context: AdapterContext,
  path: string,
  schema: T,
  body?: unknown,
): Promise<z.infer<T>> {
  return sourceRequest(`${notionConfig(context).apiUrl}/v1/${path}`, {
    token: integrationSecret(context),
    signal: context.signal,
    schema,
    app: APP,
    method: body === undefined ? "GET" : "POST",
    body,
    headers: { "notion-version": NOTION_VERSION },
  });
}

const plain = (text: { plain_text?: string }[] | undefined) =>
  (text ?? []).map((part) => part.plain_text ?? "").join("");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nameOf = (value: unknown) => (isRecord(value) && typeof value.name === "string" ? value.name : null);

const webUrl = (value: string | undefined | null) => (value && /^https?:\/\//i.test(value) ? value : null);

/** The choices of a select, multi-select or status property. */
function optionsOf(property: z.infer<typeof propertySchema>): string[] {
  const settings = (property as Record<string, unknown>)[property.type];
  if (!isRecord(settings) || !Array.isArray(settings.options)) return [];
  return settings.options.map(nameOf).filter((name): name is string => Boolean(name));
}

/** A table as Connector keeps it, from Notion's description of it. */
function tableOf(source: DataSource, base: Pick<Table, "databaseId" | "name" | "authority" | "url">): Table {
  const fields = Object.entries(source.properties).map(([key, property]): TableField => ({
    id: property.id,
    name: property.name ?? key,
    type: property.type,
    options: optionsOf(property),
  }));
  return {
    ...base,
    id: source.id,
    url: base.url ?? webUrl(source.url),
    edited: source.last_edited_time ?? null,
    title: fields.find((field) => field.type === "title")?.id ?? null,
    texts: fields
      .filter((field) => field.type === "rich_text")
      .flatMap((field) => (field.id ? [field.id] : []))
      .slice(0, MAX_TEXT_PROPERTIES),
    fields,
  };
}

/** A database's tables, read from Notion. */
async function readTables(context: AdapterContext, database: NotionDatabase): Promise<Table[]> {
  let found: z.infer<typeof databaseSchema>;
  try {
    found = await notion(context, `databases/${database.id}`, databaseSchema);
  } catch (error) {
    if (error instanceof SourceError && error.kind === "not_found") {
      throw new SourceError(
        `Notion has no database ${database.id} for the integration: share the database with it, or check its link`,
        { kind: "not_found" },
      );
    }
    throw error;
  }
  const name = plain(found.title).trim() || "Untitled";
  return Promise.all(
    found.data_sources.map(async (entry): Promise<Table> => {
      const source = await notion(context, `data_sources/${encodeURIComponent(entry.id)}`, dataSourceSchema);
      const tableName = entry.name?.trim() || plain(source.title).trim();
      return tableOf(source, {
        databaseId: database.id,
        name: found.data_sources.length > 1 && tableName ? `${name} · ${tableName}` : name,
        authority: database.authority,
        url: webUrl(found.url),
      });
    }),
  );
}

/** The databases shared with the integration: their tables, and whether more were left out. */
type Shared = { tables: Table[]; more: boolean };

/**
 * The tables Notion shares with the integration, from its search for data
 * sources, edited last first: those of at most MAX_SHARED_NOTION_DATABASES
 * databases, also their tables found further on. Its answers describe each
 * table in full, so one request reads a hundred. Tables in the trash and
 * tables outside a database (synced from other apps) do not count.
 */
async function readSharedTables(context: AdapterContext, authority: NotionAuthority): Promise<Shared> {
  const databases = new Set<string>();
  const tables: Table[] = [];
  let more = false;
  let cursor: string | null | undefined;
  for (let part = 0; part < MAX_LIST_PAGES; part += 1) {
    const list = await notion(context, "search", listSchema, {
      filter: { property: "object", value: "data_source" },
      sort: { timestamp: "last_edited_time", direction: "descending" },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const result of list.results) {
      const source = dataSourceSchema.safeParse(result);
      if (!source.success || source.data.in_trash) continue;
      const databaseId = notionIdOf(source.data.parent?.database_id ?? "");
      if (!databaseId) continue;
      if (!databases.has(databaseId)) {
        if (databases.size >= MAX_SHARED_NOTION_DATABASES) {
          more = true;
          continue;
        }
        databases.add(databaseId);
      }
      const name = plain(source.data.title).trim() || "Untitled";
      tables.push(tableOf(source.data, { databaseId, name, authority, url: null }));
    }
    cursor = list.has_more ? list.next_cursor : null;
    if (!cursor) break;
  }
  return { tables, more };
}

const memory = new Map<string, { at: number; value: unknown }>();

/**
 * What `read` gives, from memory when read for this source in the last
 * minutes (`fresh` reads it again). Settings or secrets that change start
 * over (`updatedAt`).
 */
async function remembered<T>(
  context: AdapterContext,
  name: string,
  read: () => Promise<T>,
  fresh = false,
): Promise<T> {
  const now = Date.now();
  for (const [key, entry] of memory) if (now - entry.at > MEMORY_TTL_MS) memory.delete(key);
  const key = `${context.source.id}:${context.source.updatedAt.getTime()}:${name}`;
  const kept = fresh ? undefined : memory.get(key);
  if (kept) return kept.value as T;
  const value = await read();
  memory.set(key, { at: Date.now(), value });
  return value;
}

/** A database's tables, from memory when read in the last minutes. */
function databaseTables(
  context: AdapterContext,
  database: NotionDatabase,
  options: { fresh?: boolean } = {},
): Promise<Table[]> {
  return remembered(
    context,
    `database:${database.id}:${database.authority}`,
    () => readTables(context, database),
    options.fresh,
  );
}

/** The tables shared with the integration, from memory when read in the last minutes. */
function sharedTables(
  context: AdapterContext,
  authority: NotionAuthority,
  options: { fresh?: boolean } = {},
): Promise<Shared> {
  return remembered(
    context,
    `shared:${authority}`,
    () => readSharedTables(context, authority),
    options.fresh,
  );
}

/**
 * The tables of every database of the source: the named databases, then
 * (`allShared`) the other databases shared with the integration. A part
 * that fails is left out and its failure returned: searches use the
 * others, checks fail.
 */
async function tablesOf(
  context: AdapterContext,
  options: { fresh?: boolean } = {},
): Promise<{ tables: Table[]; failure: SourceError | null; more: boolean }> {
  const config = notionConfig(context);
  integrationSecret(context);
  const [named, shared] = await Promise.all([
    Promise.allSettled(config.databases.map((database) => databaseTables(context, database, options))),
    Promise.allSettled(config.allShared ? [sharedTables(context, config.sharedAuthority, options)] : []),
  ]);
  const tables: Table[] = [];
  let failure: SourceError | null = null;
  const failed = (reason: unknown) => {
    if (reason instanceof SourceError) failure ??= reason;
    else throw reason;
  };
  for (const result of named) {
    if (result.status === "fulfilled") tables.push(...result.value);
    else failed(result.reason);
  }
  let more = false;
  // A named database keeps its own level.
  const ids = new Set(config.databases.map((database) => database.id));
  for (const result of shared) {
    if (result.status === "rejected") {
      failed(result.reason);
      continue;
    }
    more = result.value.more;
    tables.push(...result.value.tables.filter((table) => !ids.has(table.databaseId)));
  }
  return { tables, failure, more };
}

/** The tables to ask; none at all is the first failure. */
async function usableTables(context: AdapterContext): Promise<Table[]> {
  const { tables, failure } = await tablesOf(context);
  if (tables.length === 0 && failure) throw failure;
  return tables;
}

/** A table by its ID, or by its database's ID when the database has one table; null when not the source's. */
async function findTable(context: AdapterContext, externalId: string): Promise<Table | null> {
  const id = notionIdOf(externalId);
  if (!id) return null;
  const tables = await usableTables(context);
  const table = tables.find((candidate) => notionIdOf(candidate.id) === id);
  if (table) return table;
  const ofDatabase = tables.filter((candidate) => candidate.databaseId === id);
  return ofDatabase.length === 1 ? ofDatabase[0]! : null;
}

/** The table as Notion describes it now; null when Notion no longer shares it, or it moved to another database. */
async function liveTable(context: AdapterContext, table: Table): Promise<Table | null> {
  try {
    const source = await notion(context, `data_sources/${encodeURIComponent(table.id)}`, dataSourceSchema);
    const moved = notionIdOf(source.parent?.database_id ?? "") !== notionIdOf(table.databaseId);
    return source.in_trash || moved ? null : tableOf(source, table);
  } catch (error) {
    if (error instanceof SourceError && error.kind === "not_found") return null;
    throw error;
  }
}

/** The search words: quoted phrases stay whole; common words go unless nothing else is left. */
export function termsOf(query: string): string[] {
  const terms: string[] = [];
  const add = (term: string) => {
    if (!terms.some((other) => other.toLowerCase() === term.toLowerCase())) terms.push(term.slice(0, 100));
  };
  for (const match of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const phrase = match[1]?.trim();
    if (phrase) {
      add(phrase);
      continue;
    }
    const word = (match[2] ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (word.length >= 2 && !STOP_WORDS.has(word.toLowerCase())) add(word);
  }
  if (terms.length === 0) return [query.replaceAll('"', "").trim().slice(0, 100)];
  return terms.slice(0, MAX_TERMS);
}

/** Pages whose title or a text property contains each term. */
export function textFilter(table: Pick<Table, "title" | "texts">, terms: string[]): Record<string, unknown> {
  const anyProperty = (term: string) => ({
    or: [
      ...(table.title ? [{ property: table.title, title: { contains: term } }] : []),
      ...table.texts.map((id) => ({ property: id, rich_text: { contains: term } })),
    ],
  });
  return terms.length === 1 ? anyProperty(terms[0]!) : { and: terms.map(anyProperty) };
}

const LAST_EDITED_FIRST = [{ timestamp: "last_edited_time", direction: "descending" }];

/** A table's pages in Notion's answer to a query: not in the trash, and still in the table's database. */
function pagesOf(list: List, table: Table): Page[] {
  return list.results.flatMap((result) => {
    const page = pageSchema.safeParse(result);
    // A table may have moved to another database since it was read: each page's own parent counts.
    return page.success && !gone(page.data) && parentDatabase(page.data) === table.databaseId
      ? [page.data]
      : [];
  });
}

/** One query of a table's pages. */
function queryTable(context: AdapterContext, table: Table, body: Record<string, unknown>): Promise<List> {
  return notion(context, `data_sources/${encodeURIComponent(table.id)}/query`, listSchema, body);
}

/** The pages each table returns for its body; tables that fail are left out, unless all do. */
async function queryTables(
  context: AdapterContext,
  tables: Table[],
  bodyOf: (table: Table) => Record<string, unknown> | null,
  /** When the search began: reading the tables may have used some of its time. */
  started: number,
): Promise<{ found: { page: Page; table: Table }[]; answered: Set<string> }> {
  const asked = tables.flatMap((table) => {
    const body = bodyOf(table);
    return body ? [{ table, body }] : [];
  });
  const left = started + config().SOURCE_TIMEOUT_SECONDS * 500 - Date.now();
  const spacing = Math.min(QUERY_SPACING_MS, Math.max(0, left) / Math.max(1, asked.length - QUERY_BURST));
  const settled = await Promise.allSettled(
    asked.map(async ({ table, body }, index) => {
      if (index >= QUERY_BURST) {
        // Cut short when time is up; the request below then fails as too slow.
        await sleep((index - QUERY_BURST + 1) * spacing, undefined, {
          signal: context.signal,
        }).catch(() => undefined);
      }
      return pagesOf(await queryTable(context, table, body), table).map((page) => ({ page, table }));
    }),
  );
  const found: { page: Page; table: Table }[] = [];
  /** IDs of the tables Notion answered for. */
  const answered = new Set<string>();
  let failure: SourceError | null = null;
  for (const [index, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      found.push(...result.value);
      answered.add(asked[index]!.table.id);
    } else if (result.reason instanceof SourceError) failure ??= result.reason;
    else throw result.reason;
  }
  if (failure && settled.every((result) => result.status === "rejected")) throw failure;
  return { found, answered };
}

/** In Notion's trash, or archived. */
const gone = (page: Page) => Boolean(page.in_trash || page.is_archived);

/** The database a page lives in; null outside one. */
function parentDatabase(page: Page): string | null {
  const parent = page.parent;
  if (!parent || (parent.type !== "data_source_id" && parent.type !== "database_id")) return null;
  return parent.database_id ? notionIdOf(parent.database_id) : null;
}

const textOf = (value: unknown) =>
  Array.isArray(value) ? plain(value.filter(isRecord) as { plain_text?: string }[]) : "";

const day = (value: unknown) => (typeof value === "string" ? value.slice(0, 10) : null);

/** A property's value as text; null when empty or not shown (relations, buttons). */
export function valueText(property: PropertyValue): string | null {
  const value = (property as Record<string, unknown>)[property.type];
  let text: string | null = null;
  switch (property.type) {
    case "title":
    case "rich_text":
      text = textOf(value);
      break;
    case "select":
    case "status":
      text = nameOf(value);
      break;
    case "multi_select":
    case "people":
      text = Array.isArray(value)
        ? value
            .map(nameOf)
            .filter((name): name is string => Boolean(name))
            .join(", ")
        : null;
      break;
    case "created_by":
    case "last_edited_by":
      text = nameOf(value);
      break;
    case "files":
      text = Array.isArray(value)
        ? value
            .map(nameOf)
            .filter((name): name is string => Boolean(name))
            .join(", ")
        : null;
      break;
    case "date":
      if (isRecord(value) && typeof value.start === "string") {
        text = typeof value.end === "string" ? `${value.start} – ${value.end}` : value.start;
      }
      break;
    case "number":
      text = typeof value === "number" ? String(value) : null;
      break;
    case "checkbox":
      text = value === true ? "Yes" : value === false ? "No" : null;
      break;
    case "url":
    case "email":
    case "phone_number":
      text = typeof value === "string" ? value : null;
      break;
    case "created_time":
    case "last_edited_time":
      text = day(value);
      break;
    case "unique_id":
      if (isRecord(value) && typeof value.number === "number") {
        text =
          typeof value.prefix === "string" && value.prefix
            ? `${value.prefix}-${value.number}`
            : String(value.number);
      }
      break;
    case "formula":
      if (isRecord(value) && typeof value.type === "string") {
        const result = value[value.type];
        text =
          typeof result === "string" || typeof result === "number"
            ? String(result)
            : typeof result === "boolean"
              ? result
                ? "Yes"
                : "No"
              : isRecord(result) && typeof result.start === "string"
                ? result.start
                : null;
      }
      break;
    case "rollup":
      if (isRecord(value) && typeof value.type === "string") {
        const result = value[value.type];
        if (typeof result === "number") text = String(result);
        else if (isRecord(result) && typeof result.start === "string") text = result.start;
        else if (Array.isArray(result)) {
          text = result
            .map((item) =>
              isRecord(item) && typeof item.type === "string" ? valueText(item as PropertyValue) : null,
            )
            .filter((item): item is string => Boolean(item))
            .join(", ");
        }
      }
      break;
    case "verification":
      text = isRecord(value) && typeof value.state === "string" ? value.state : null;
      break;
  }
  return text?.trim() ? text.trim() : null;
}

function pageTitle(page: Page): string {
  for (const property of Object.values(page.properties)) {
    if (property.type === "title") return valueText(property) ?? "Untitled";
  }
  return "Untitled";
}

/** The page in Notion: its own link, else one on the workspace's address. */
function pageUrl(page: Page, config: NotionConfig): string {
  if (page.url && /^https?:\/\//i.test(page.url)) return page.url;
  return `${config.baseUrl}/${page.id.replaceAll("-", "")}`;
}

/** The first status property, as Notion shows it (e.g. "In progress"). */
function pageStatus(page: Page): string | null {
  for (const property of Object.values(page.properties)) {
    if (property.type === "status") return valueText(property);
  }
  return null;
}

const cut = (text: string, length = MAX_SNIPPET) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

/** The text property that matched (around the match), else the page's other properties. */
export function snippetOf(page: Page, terms: string[]): string {
  const lowered = terms.map((term) => term.toLowerCase());
  const texts = Object.values(page.properties)
    .filter((property) => property.type === "rich_text")
    .map(valueText)
    .filter((text): text is string => Boolean(text))
    .map((text) => text.replace(/\s+/g, " "));
  for (const text of texts) {
    const index = Math.min(
      ...lowered.map((term) => text.toLowerCase().indexOf(term)).filter((position) => position >= 0),
    );
    if (!Number.isFinite(index)) continue;
    const start = index > MAX_SNIPPET / 2 ? index - 60 : 0;
    return start > 0 ? `…${cut(text.slice(start), MAX_SNIPPET - 1)}` : cut(text);
  }
  if (texts[0]) return cut(texts[0]);
  const facts = Object.entries(page.properties)
    .filter(([, property]) => property.type !== "title")
    .map(([name, property]) => {
      const text = valueText(property);
      return text ? `${name}: ${text.replace(/\s+/g, " ")}` : null;
    })
    .filter(Boolean)
    .join(" · ");
  return cut(facts);
}

function hitOf(page: Page, table: Table, config: NotionConfig, terms: string[]): Hit {
  return {
    type: "page",
    externalId: page.id,
    title: pageTitle(page),
    url: pageUrl(page, config),
    snippet: snippetOf(page, terms),
    authority: table.authority,
    date: page.last_edited_time ?? null,
    status: pageStatus(page),
  };
}

/** How well a title matches: one for each word in it, one more when all are. */
function titleScore(title: string, terms: string[]): number {
  const lowered = title.toLowerCase();
  const matched = terms.filter((term) => lowered.includes(term.toLowerCase())).length;
  return matched + (matched === terms.length ? 1 : 0);
}

const newestFirst = (a: { page: Page }, b: { page: Page }) =>
  (b.page.last_edited_time ?? "").localeCompare(a.page.last_edited_time ?? "");

/** The table in Notion: its own link, else its database's on the workspace's address. */
function tableUrl(table: Table, config: NotionConfig): string {
  return table.url ?? `${config.baseUrl}/${table.databaseId.replaceAll("-", "")}`;
}

/** Fields in Notion's order, the title first. */
function fieldsOf(table: Pick<Table, "fields">): TableField[] {
  return [
    ...table.fields.filter((field) => field.type === "title"),
    ...table.fields.filter((field) => field.type !== "title"),
  ];
}

/** A table as a search result: its name and its fields. */
function tableHit(table: Table, config: NotionConfig): Hit {
  return {
    type: "database",
    externalId: table.id,
    title: table.name,
    url: tableUrl(table, config),
    snippet: cut(
      `Database with the fields ${fieldsOf(table)
        .map((field) => field.name)
        .join(", ")}`,
    ),
    authority: table.authority,
    date: table.edited,
    status: null,
  };
}

/**
 * The source's database a page lives in, with its level and its tables
 * (when Notion described them); null for pages elsewhere.
 */
async function pageDatabase(
  context: AdapterContext,
  config: NotionConfig,
  page: Page,
): Promise<{ authority: Authority; tables: Table[] } | null> {
  const id = parentDatabase(page);
  if (!id) return null;
  const named = config.databases.find((database) => database.id === id);
  if (named) {
    // The table's name is context, not a condition: a failure leaves it out.
    const tables = await databaseTables(context, named).catch(() => [] as Table[]);
    return { authority: named.authority, tables };
  }
  if (!config.allShared) return null;
  // Whether the database is shared is a condition: a failure fails the read.
  const tables = (await sharedTables(context, config.sharedAuthority)).tables.filter(
    (table) => table.databaseId === id,
  );
  return tables.length > 0 ? { authority: config.sharedAuthority, tables } : null;
}

/** Notion's tags inside a line (styles, a mention of a person); other tags end a line. */
const INLINE_TAGS = new Set(["b", "i", "s", "u", "span", "code", "mention"]);
const TAG = /(?<!\\)<\/?([a-z][a-z0-9_-]*)(?:\s+[a-z][a-z0-9_:-]*(?:="[^"]*")?)*\s*\/?>/gi;

function attributesOf(text: string): Record<string, string> {
  return Object.fromEntries(
    [...text.matchAll(/([a-z][a-z0-9_:-]*)="([^"]*)"/gi)].map((match) => [match[1]!, match[2]!]),
  );
}

/** One line of Notion's Markdown outside code, without its tags. */
function untag(text: string): string {
  return text
    .replace(
      /(?<!\\)<(page|database|mention)\b([^>]*)>([^<]*)<\/\1>/gi,
      (_, _tag: string, attributes: string, label: string) => {
        const url = webUrl(attributesOf(attributes).url);
        return url && label ? `[${label}](${url})` : label;
      },
    )
    .replace(
      /(?<!\\)<image\b([^>]*?)\s*(?:\/>|>([^<]*)<\/image>)/gi,
      (_, attributes: string, caption?: string) => {
        const source = webUrl(attributesOf(attributes).source);
        return source ? `![${caption ?? ""}](${source})` : (caption ?? "");
      },
    )
    .replace(/(?<!\\)<date\b([^>]*?)\s*\/>/gi, (_, attributes: string) => {
      const { start, end } = attributesOf(attributes);
      return [start, end].filter(Boolean).join(" – ");
    })
    .replace(TAG, (_, name: string) => (INLINE_TAGS.has(name.toLowerCase()) ? "" : "\n"));
}

/**
 * Notion's Markdown as plain Markdown. Notion writes callouts, toggles,
 * columns, styled tables, mentions and dates as XML-style tags, which
 * Markdown renderers drop together with their text: links to pages and
 * images stay links, dates their dates, the other tags go and their text
 * stays. Code is left as it is.
 */
export function plainMarkdown(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced || /^\s*(```|~~~)/.test(line)) return line;
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, index) => (index % 2 === 1 ? part : untag(part)))
        .join("");
    })
    .join("\n");
}

/** A page as Markdown: its title, one line per filled property, then its content. */
export function pageText(page: Page, content: { markdown: string; truncated?: boolean } | null): string {
  const lines = [`# ${pageTitle(page)}`, ""];
  for (const [name, property] of Object.entries(page.properties)) {
    if (property.type === "title") continue;
    const text = valueText(property);
    if (!text) continue;
    if (text.includes("\n")) lines.push(`**${name}:**`, "", text, "");
    else lines.push(`- **${name}:** ${text}`);
  }
  if (content?.markdown.trim()) lines.push("", plainMarkdown(content.markdown).trim());
  if (content?.truncated) lines.push("", "(Notion sent only the start of this page; open it for the rest.)");
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A query that does not fit the table (a field it lacks, a value a field cannot take): the caller's mistake. */
export class InvalidQuery extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQuery";
  }
}

/** Connector's operators in Notion's words, per kind of field. */
type Operators = Partial<Record<RowOperator, string>>;

const EMPTY: Operators = { is_empty: "is_empty", is_not_empty: "is_not_empty" };
const TEXT_OPERATORS: Operators = {
  equals: "equals",
  not_equals: "does_not_equal",
  contains: "contains",
  not_contains: "does_not_contain",
  starts_with: "starts_with",
  ends_with: "ends_with",
  ...EMPTY,
};
const COMPARE: Operators = {
  equals: "equals",
  not_equals: "does_not_equal",
  greater_than: "greater_than",
  greater_than_or_equal: "greater_than_or_equal_to",
  less_than: "less_than",
  less_than_or_equal: "less_than_or_equal_to",
};
const NUMBER_OPERATORS: Operators = { ...COMPARE, ...EMPTY };
const CHECKBOX_OPERATORS: Operators = { equals: "equals", not_equals: "does_not_equal" };
const CHOICE_OPERATORS: Operators = { equals: "equals", not_equals: "does_not_equal", ...EMPTY };
/** Multi-selects, people and relations hold several values: equals means one of them is. */
const SEVERAL: Operators = {
  contains: "contains",
  not_contains: "does_not_contain",
  equals: "contains",
  not_equals: "does_not_contain",
  ...EMPTY,
};
const RELATIVE: Operators = {
  past_week: "past_week",
  past_month: "past_month",
  past_year: "past_year",
  this_week: "this_week",
  next_week: "next_week",
  next_month: "next_month",
  next_year: "next_year",
};
const TIME_OPERATORS: Operators = {
  equals: "equals",
  before: "before",
  after: "after",
  on_or_before: "on_or_before",
  on_or_after: "on_or_after",
  less_than: "before",
  greater_than: "after",
  less_than_or_equal: "on_or_before",
  greater_than_or_equal: "on_or_after",
  ...RELATIVE,
};
const DATE_OPERATORS: Operators = { ...TIME_OPERATORS, ...EMPTY };

/** The operators each type of field takes; a type without any cannot be filtered by. */
const OPERATORS: Record<string, Operators> = {
  title: TEXT_OPERATORS,
  rich_text: TEXT_OPERATORS,
  url: TEXT_OPERATORS,
  email: TEXT_OPERATORS,
  phone_number: TEXT_OPERATORS,
  number: NUMBER_OPERATORS,
  unique_id: COMPARE,
  checkbox: CHECKBOX_OPERATORS,
  select: CHOICE_OPERATORS,
  status: CHOICE_OPERATORS,
  multi_select: SEVERAL,
  date: DATE_OPERATORS,
  created_time: TIME_OPERATORS,
  last_edited_time: TIME_OPERATORS,
  people: SEVERAL,
  created_by: { contains: "contains", not_contains: "does_not_contain", equals: "contains" },
  last_edited_by: { contains: "contains", not_contains: "does_not_contain", equals: "contains" },
  relation: SEVERAL,
  files: EMPTY,
};

/** A formula's result decides its operators; Notion does not say which it has, the filter does. */
const FORMULA_OPERATORS = {
  string: TEXT_OPERATORS,
  number: NUMBER_OPERATORS,
  date: DATE_OPERATORS,
  checkbox: CHECKBOX_OPERATORS,
} as const;
type FormulaResult = keyof typeof FORMULA_OPERATORS;

const NUMBER_ONLY = new Set<RowOperator>([
  "greater_than",
  "greater_than_or_equal",
  "less_than",
  "less_than_or_equal",
]);
const DATE_ONLY = new Set<RowOperator>([
  "before",
  "after",
  "on_or_before",
  "on_or_after",
  ...(Object.keys(RELATIVE) as RowOperator[]),
]);

function formulaResult(filter: RowFilter): FormulaResult {
  if (typeof filter.value === "boolean") return "checkbox";
  if (DATE_ONLY.has(filter.op)) return "date";
  if (typeof filter.value === "number" || NUMBER_ONLY.has(filter.op)) return "number";
  return "string";
}

/** A day (2026-11-30) or a moment (2026-11-30T09:00:00Z) as Notion takes it. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** In that form, and a day the calendar has (not 2026-02-31). */
const isDate = (text: string) =>
  ISO_DATE.test(text) &&
  !Number.isNaN(Date.parse(text)) &&
  new Date(Date.parse(text.slice(0, 10))).toISOString().startsWith(text.slice(0, 10));

const listed = (names: string[], most = 30) =>
  names.length > most ? `${names.slice(0, most).join(", ")}, …` : names.join(", ");

/** A field of the table by its name (exactly, else in any case), or one of the times every page has. */
function fieldNamed(table: Pick<Table, "name" | "fields">, name: string): TableField {
  const lowered = name.toLowerCase();
  const field =
    table.fields.find((candidate) => candidate.name === name) ??
    table.fields.find((candidate) => candidate.name.toLowerCase() === lowered);
  if (field) return field;
  const time = ROW_TIMESTAMPS.find((timestamp) => timestamp === lowered);
  if (time) return { id: null, name: time, type: time, options: [] };
  throw new InvalidQuery(
    `${table.name} has no field “${name}”; its fields are ${listed(fieldsOf(table).map((candidate) => candidate.name))}, and created_time and last_edited_time`,
  );
}

/** The IDs of the people a name means; an unknown name is the caller's mistake. */
export type PeopleNamed = (name: string) => Promise<string[]>;

/** What a filter compares the field with, as Notion takes it. */
async function operandOf(
  field: TableField,
  type: string,
  filter: RowFilter,
  peopleNamed: PeopleNamed,
): Promise<unknown> {
  if (filter.op === "is_empty" || filter.op === "is_not_empty") return true;
  if (filter.op in RELATIVE) return {};
  const value = filter.value;
  if (value === undefined || value === null || value === "")
    throw new InvalidQuery(`Give a value to compare ${field.name} with`);
  const text = String(value);
  switch (type) {
    case "number":
    case "unique_id": {
      // A unique ID may come with its prefix (OPS-12).
      const number =
        typeof value === "number"
          ? value
          : Number(type === "unique_id" ? (/(\d+)$/.exec(text)?.[1] ?? Number.NaN) : text);
      if (typeof value === "boolean" || !Number.isFinite(number))
        throw new InvalidQuery(`${field.name} takes a number`);
      return number;
    }
    case "checkbox": {
      if (value === true || /^(true|yes)$/i.test(text)) return true;
      if (value === false || /^(false|no)$/i.test(text)) return false;
      throw new InvalidQuery(`${field.name} takes true or false`);
    }
    case "date":
    case "created_time":
    case "last_edited_time":
      if (!isDate(text)) throw new InvalidQuery(`${field.name} takes a date, e.g. 2026-11-30`);
      return text;
    case "select":
    case "status":
    case "multi_select": {
      if (field.options.length === 0) return text;
      const option =
        field.options.find((candidate) => candidate === text) ??
        field.options.find((candidate) => candidate.toLowerCase() === text.toLowerCase());
      if (!option)
        throw new InvalidQuery(
          `${field.name} has no option “${text}”; its options are ${listed(field.options)}`,
        );
      return option;
    }
    case "people":
    case "created_by":
    case "last_edited_by":
      return peopleNamed(text);
    case "relation": {
      // An item ID (notion:page:…), a link or a Notion ID.
      const id = notionIdOf(text.split(":").at(-1) ?? "");
      if (!id) throw new InvalidQuery(`${field.name} takes a page's ID, e.g. notion:page:…`);
      return id;
    }
    default:
      return text;
  }
}

/** One filter as Notion's filter. */
export async function conditionOf(
  table: Pick<Table, "name" | "fields">,
  filter: RowFilter,
  peopleNamed: PeopleNamed,
): Promise<Record<string, unknown>> {
  const field = fieldNamed(table, filter.field);
  const formula = field.type === "formula" ? formulaResult(filter) : null;
  const operators = formula ? FORMULA_OPERATORS[formula] : OPERATORS[field.type];
  if (!operators) throw new InvalidQuery(`Connector cannot filter by ${field.name} (${field.type})`);
  const operator = operators[filter.op];
  if (!operator)
    throw new InvalidQuery(
      `${field.name} (${formula ? `formula, as ${formula}` : field.type}) takes ${Object.keys(operators).join(", ")}`,
    );
  const operand = await operandOf(field, formula ?? field.type, filter, peopleNamed);
  if (field.type === "created_time" || field.type === "last_edited_time") {
    return { timestamp: field.type, [field.type]: { [operator]: operand } };
  }
  if (formula) return { property: field.id, formula: { [formula]: { [operator]: operand } } };
  if (Array.isArray(operand)) {
    // A name may fit several people: any of them, or none of them.
    const each = operand.map((id: unknown) => ({ property: field.id, [field.type]: { [operator]: id } }));
    return each.length === 1 ? each[0]! : { [operator === "contains" ? "or" : "and"]: each };
  }
  return { property: field.id, [field.type]: { [operator]: operand } };
}

/** The body of Notion's query for rows; the last edited first unless sorted otherwise. */
export async function queryBody(
  table: Pick<Table, "name" | "fields">,
  query: RowQuery,
  peopleNamed: PeopleNamed,
): Promise<Record<string, unknown>> {
  const conditions: Record<string, unknown>[] = [];
  for (const filter of query.filters) conditions.push(await conditionOf(table, filter, peopleNamed));
  const filter =
    conditions.length === 0
      ? null
      : conditions.length === 1
        ? conditions[0]!
        : { [query.match === "any" ? "or" : "and"]: conditions };
  const sorts = query.sorts.map((sort) => {
    const field = fieldNamed(table, sort.field);
    return field.type === "created_time" || field.type === "last_edited_time"
      ? { timestamp: field.type, direction: sort.direction }
      : { property: field.name, direction: sort.direction };
  });
  return {
    ...(filter ? { filter } : {}),
    sorts: sorts.length > 0 ? sorts : LAST_EDITED_FIRST,
    page_size: query.limit,
    ...(query.cursor ? { start_cursor: query.cursor } : {}),
  };
}

type Person = { id: string; name: string };

/** The workspace's people with a name (Notion's users), for filters by person. */
async function readPeople(context: AdapterContext): Promise<Person[]> {
  const people: Person[] = [];
  let cursor: string | null | undefined;
  for (let part = 0; part < MAX_LIST_PAGES; part += 1) {
    const after = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "";
    const list = await notion(context, `users?page_size=100${after}`, listSchema);
    for (const result of list.results) {
      const user = userSchema.safeParse(result);
      const name = user.success ? user.data.name?.trim() : undefined;
      if (user.success && name) people.push({ id: user.data.id, name });
    }
    cursor = list.has_more ? list.next_cursor : null;
    if (!cursor) break;
  }
  return people;
}

/** The most people one name in a filter may stand for. */
const MAX_PEOPLE_NAMED = 10;

/** A Notion user ID as it is; a name as everyone called so, else everyone whose name contains it. */
async function peopleNamed(context: AdapterContext, name: string): Promise<string[]> {
  const id = notionIdOf(name);
  if (id) return [id];
  let people: Person[];
  try {
    people = await remembered(context, "people", () => readPeople(context));
  } catch (error) {
    if (error instanceof SourceError && error.kind === "refused")
      throw new InvalidQuery(
        "Notion does not tell the integration people's names: an admin adds the capability Read user information to it",
      );
    throw error;
  }
  const lowered = name.toLowerCase();
  const exact = people.filter((person) => person.name.toLowerCase() === lowered);
  const found =
    exact.length > 0 ? exact : people.filter((person) => person.name.toLowerCase().includes(lowered));
  if (found.length === 0) throw new InvalidQuery(`Notion has no one named “${name}”`);
  // Leaving some out would answer wrongly, above all for not_contains.
  if (found.length > MAX_PEOPLE_NAMED)
    throw new InvalidQuery(
      `More than ${MAX_PEOPLE_NAMED} people match “${name}”: use a full name or a Notion user ID`,
    );
  return found.map((person) => person.id);
}

/** The longest text of one field of a row. */
const MAX_FIELD_TEXT = 500;

function rowOf(page: Page, config: NotionConfig): RowHit {
  const fields: Record<string, string> = {};
  for (const [name, property] of Object.entries(page.properties)) {
    if (property.type === "title") continue;
    const text = valueText(property);
    if (text) fields[name] = cut(text.replace(/\s+/g, " "), MAX_FIELD_TEXT);
  }
  return {
    type: "page",
    externalId: page.id,
    title: pageTitle(page),
    url: pageUrl(page, config),
    date: page.last_edited_time ?? null,
    status: pageStatus(page),
    fields,
  };
}

/** Pages a database's item lists, the last edited first. */
const DATABASE_ITEM_PAGES = 25;

/** Columns of the list of pages besides the title: fields with short values. */
const SHORT_TYPES = new Set([
  "status",
  "select",
  "multi_select",
  "people",
  "date",
  "number",
  "checkbox",
  "unique_id",
  "formula",
  "created_by",
  "last_edited_by",
]);
const MAX_COLUMNS = 5;

const cell = (text: string) => cut(text.replace(/\s+/g, " ").replaceAll("|", "\\|"), 80);

/** A table as Markdown: its fields with their options, then its pages edited last. */
export function databaseText(
  table: Pick<Table, "name" | "fields">,
  pages: Page[],
  config: NotionConfig,
): string {
  const fields = fieldsOf(table);
  const lines = [`# ${table.name}`, "", "A Notion database: each row is a page. Fields:", ""];
  for (const field of fields) {
    const options = field.options.length > 0 ? `: ${listed(field.options)}` : "";
    lines.push(`- **${field.name}** (${field.type})${options}`);
  }
  if (pages.length === 0) return [...lines, "", "It has no pages yet."].join("\n");
  const columns = fields.filter((field) => SHORT_TYPES.has(field.type)).slice(0, MAX_COLUMNS);
  const title = fields.find((field) => field.type === "title")?.name ?? "Title";
  lines.push(
    "",
    "## Edited last",
    "",
    `| ${[title, ...columns.map((column) => column.name)].map(cell).join(" | ")} |`,
    `| ${["---", ...columns.map(() => "---")].join(" | ")} |`,
  );
  for (const page of pages) {
    const values = columns.map((column) => {
      const property = page.properties[column.name];
      return cell(property ? (valueText(property) ?? "") : "");
    });
    lines.push(`| ${[`[${cell(pageTitle(page))}](${pageUrl(page, config)})`, ...values].join(" | ")} |`);
  }
  return lines.join("\n");
}

/** A table as an item: its fields and its pages edited last, which it relates to. */
async function databaseItem(context: AdapterContext, externalId: string): Promise<FetchedItem | null> {
  const config = notionConfig(context);
  const table = await findTable(context, externalId);
  if (!table) return null;
  const pages = pagesOf(
    await queryTable(context, table, { sorts: LAST_EDITED_FIRST, page_size: DATABASE_ITEM_PAGES }),
    table,
  );
  return {
    type: "database",
    externalId: table.id,
    title: table.name,
    url: tableUrl(table, config),
    authority: table.authority,
    // The later of the table's own change and its pages', so it is never older than in search.
    date: [table.edited, pages[0]?.last_edited_time ?? null].reduce<string | null>(
      (latest, date) => (date && (!latest || date > latest) ? date : latest),
      null,
    ),
    status: null,
    text: databaseText(table, pages, config).slice(0, MAX_ITEM_TEXT),
    metadata: { fields: fieldsOf(table).map((field) => field.name) },
    related: pages.map((page) => ({
      id: formatItemId({ source: context.source.slug, type: "page", externalId: page.id }),
      title: pageTitle(page),
      relation: "page",
    })),
  };
}

async function pageItem(context: AdapterContext, externalId: string): Promise<FetchedItem | null> {
  const id = notionIdOf(externalId);
  if (!id) return null;
  const config = notionConfig(context);
  let page: Page;
  try {
    page = await notion(context, `pages/${id}`, pageSchema);
  } catch (error) {
    if (error instanceof SourceError && error.kind === "not_found") return null;
    throw error;
  }
  if (gone(page)) return null;
  const database = await pageDatabase(context, config, page);
  if (!database) return null;
  // v2: plain Markdown (tables as GFM); v1 is deprecated.
  const content = await notion(context, `pages/${id}/markdown?markdown_version=v2`, markdownSchema).catch(
    (error: unknown) => {
      // A page without content Notion can render keeps its properties.
      if (error instanceof SourceError && error.kind === "not_found") return null;
      throw error;
    },
  );
  const { tables } = database;
  const table =
    tables.find((candidate) => notionIdOf(candidate.id) === notionIdOf(page.parent?.data_source_id ?? "")) ??
    (tables.length === 1 ? tables[0] : undefined);
  return {
    type: "page",
    externalId: page.id,
    title: pageTitle(page),
    url: pageUrl(page, config),
    authority: database.authority,
    date: page.last_edited_time ?? null,
    status: pageStatus(page),
    text: pageText(page, content).slice(0, MAX_ITEM_TEXT),
    metadata: { database: table?.name ?? null },
    related: table
      ? [
          {
            id: formatItemId({ source: context.source.slug, type: "database", externalId: table.id }),
            title: table.name,
            relation: "database",
          },
        ]
      : [],
  };
}

/** Names in a check's message: the first few, and how many more. */
const fewNames = (names: string[], most = 8) =>
  names.length > most
    ? `${names.slice(0, most).join(", ")} and ${names.length - most} more`
    : names.join(", ");

export const notionAdapter: Adapter = {
  kind: "notion",

  async check(context) {
    const config = notionConfig(context);
    const { tables, failure, more } = await tablesOf(context, { fresh: true });
    if (failure) throw failure;
    if (tables.length === 0) {
      throw new SourceError(
        config.allShared
          ? "Notion shares no databases with the integration: share them with it in Notion"
          : "Notion's databases have no tables to search",
      );
    }
    const names = fewNames([...new Set(tables.map((table) => table.name))]);
    return more
      ? `Reached Notion; searching ${names}. More than ${MAX_SHARED_NOTION_DATABASES} databases are shared with the integration: Connector searches the ${MAX_SHARED_NOTION_DATABASES} edited last`
      : `Reached Notion; searching ${names}`;
  },

  async search(context, query, limit) {
    const started = Date.now();
    const config = notionConfig(context);
    const tables = await usableTables(context);
    const terms = termsOf(query);
    const pageSize = Math.min(100, Math.max(20, limit * 2));
    const { found, answered } = await queryTables(
      context,
      tables,
      (table) =>
        table.title || table.texts.length > 0
          ? { filter: textFilter(table, terms), sorts: LAST_EDITED_FIRST, page_size: pageSize }
          : null,
      started,
    );
    // Tables whose name matches come along, when Notion answered for them now: agents list their
    // rows. At the same score, a table first.
    const ranked = [
      ...tables
        .filter((table) => answered.has(table.id))
        .map((table) => ({ hit: tableHit(table, config), score: titleScore(table.name, terms) + 0.5 }))
        .filter((entry) => entry.score >= 1.5)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_TABLE_HITS),
      ...found.map(({ page, table }) => ({
        hit: hitOf(page, table, config, terms),
        score: titleScore(pageTitle(page), terms),
      })),
    ];
    return ranked
      .sort((a, b) => b.score - a.score || (b.hit.date ?? "").localeCompare(a.hit.date ?? ""))
      .slice(0, limit)
      .map((entry) => entry.hit);
  },

  async fetch(context, type, externalId) {
    if (type === "database") return databaseItem(context, externalId);
    if (type === "page") return pageItem(context, externalId);
    return null;
  },

  async recent(context, since, limit) {
    const started = Date.now();
    const config = notionConfig(context);
    const tables = await usableTables(context);
    const { found } = await queryTables(
      context,
      tables,
      () => ({
        filter: { timestamp: "last_edited_time", last_edited_time: { on_or_after: since.toISOString() } },
        sorts: LAST_EDITED_FIRST,
        page_size: Math.min(100, limit),
      }),
      started,
    );
    return found
      .sort(newestFirst)
      .slice(0, limit)
      .map(({ page, table }) => hitOf(page, table, config, []));
  },

  async rows(context, type, externalId, query) {
    if (type !== "database") return null;
    const config = notionConfig(context);
    let table = await findTable(context, externalId);
    if (!table) return null;
    const people = (name: string) => peopleNamed(context, name);
    let body: Record<string, unknown>;
    try {
      body = await queryBody(table, query, people);
    } catch (error) {
      if (!(error instanceof InvalidQuery)) throw error;
      // Connector read the table minutes ago: before refusing, ask Notion whether it is still
      // shared and how it looks now (a field may be new).
      table = await liveTable(context, table);
      if (!table) return null;
      try {
        body = await queryBody(table, query, people);
      } catch (again) {
        if (again instanceof InvalidQuery) return { ok: false, invalid: again.message };
        throw again;
      }
    }
    let list: List;
    try {
      list = await queryTable(context, table, body);
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      if (error.kind === "not_found") return null;
      // Notion found the query invalid (a cursor it did not give, a choice removed just now).
      if (error.kind === "rejected") return { ok: false, invalid: error.message };
      throw error;
    }
    return {
      ok: true,
      database: { title: table.name, url: tableUrl(table, config), authority: table.authority },
      fields: fieldsOf(table).map(({ name, type: fieldType, options }) => ({
        name,
        type: fieldType,
        options,
      })),
      rows: pagesOf(list, table).map((page) => rowOf(page, config)),
      next: list.has_more && list.next_cursor ? list.next_cursor : null,
    };
  },
};
