import { z } from "zod";
import { authoritySchema, sourceKindSchema } from "../sources";
import { NOT_STORABLE_MESSAGE, storable } from "./common";

/** Matched words in snippets of the search page are wrapped in these characters. */
export const HIGHLIGHT_START = "\u0002";
export const HIGHLIGHT_END = "\u0003";

const sourceListParam = z.preprocess(
  (value) =>
    typeof value === "string"
      ? value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : value,
  z.array(z.string().max(40)).max(20).optional(),
);

export const searchQuerySchema = z.object({
  q: z.string().trim().min(1, "Enter a search").max(300).refine(storable, NOT_STORABLE_MESSAGE),
  /** Source slugs, comma-separated; empty: every source the caller may use. */
  sources: sourceListParam,
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const sourceRefSchema = z.object({
  slug: z.string(),
  name: z.string(),
  kind: sourceKindSchema,
});
export type SourceRef = z.infer<typeof sourceRefSchema>;

export const searchResultSchema = z.object({
  /** `<source>:<type>:<id>`, for fetch. */
  id: z.string(),
  title: z.string(),
  /** The item in its app. */
  url: z.string(),
  /** A short excerpt; on the search page with highlight marks. */
  snippet: z.string(),
  type: z.string(),
  source: sourceRefSchema,
  /** Level in the source order (lower wins when sources disagree). */
  authority: authoritySchema,
  /** Last change, decision or publication date. */
  date: z.string().nullable(),
  /** E.g. "in force", "superseded by LB-14", "draft". */
  status: z.string().nullable(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

/** How each source answered. */
export const sourceOutcomeSchema = z.object({
  slug: z.string(),
  name: z.string(),
  ok: z.boolean(),
  count: z.number().int(),
  ms: z.number().int(),
  /** Why the source did not answer; short and plain. */
  error: z.string().nullable(),
});
export type SourceOutcome = z.infer<typeof sourceOutcomeSchema>;

export const searchResponseSchema = z.object({
  query: z.string(),
  results: z.array(searchResultSchema),
  sources: z.array(sourceOutcomeSchema),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const metadataValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string()),
]);

/** One item, read in full. */
export const itemSchema = searchResultSchema.omit({ snippet: true }).extend({
  /** The whole item as text (Markdown where the app uses it). */
  text: z.string(),
  metadata: z.record(z.string(), metadataValueSchema),
  /** Items this one points to (e.g. the decision it replaced). */
  related: z.array(z.object({ id: z.string().nullable(), title: z.string(), relation: z.string() })),
});
export type Item = z.infer<typeof itemSchema>;

/**
 * How a filter compares a database's field with its value. Which apply
 * depends on the field's type; the relative dates (`past_week` …) and
 * `is_empty`, `is_not_empty` take no value.
 */
export const ROW_OPERATORS = [
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "greater_than",
  "greater_than_or_equal",
  "less_than",
  "less_than_or_equal",
  "before",
  "after",
  "on_or_before",
  "on_or_after",
  "is_empty",
  "is_not_empty",
  "past_week",
  "past_month",
  "past_year",
  "this_week",
  "next_week",
  "next_month",
  "next_year",
] as const;
export const rowOperatorSchema = z.enum(ROW_OPERATORS);
export type RowOperator = z.infer<typeof rowOperatorSchema>;

/** Fields that every database has besides its own: when a row was made and last changed. */
export const ROW_TIMESTAMPS = ["created_time", "last_edited_time"] as const;

const fieldNameSchema = z
  .string()
  .trim()
  .min(1, "Name a field")
  .max(200)
  .refine(storable, NOT_STORABLE_MESSAGE);

export const rowFilterSchema = z.object({
  /** A field of the database by its name, or `created_time` / `last_edited_time`. */
  field: fieldNameSchema,
  op: rowOperatorSchema,
  value: z
    .union([z.string().trim().max(500).refine(storable, NOT_STORABLE_MESSAGE), z.number(), z.boolean()])
    .nullable()
    .optional(),
});
export type RowFilter = z.infer<typeof rowFilterSchema>;

export const rowSortSchema = z.object({
  field: fieldNameSchema,
  direction: z.enum(["ascending", "descending"]).default("ascending"),
});

/** Rows of a database item (`POST /api/v1/items/<id>/rows`): filtered, sorted, a page at a time. */
export const rowQuerySchema = z.object({
  filters: z.array(rowFilterSchema).max(20, "Use at most 20 filters").default([]),
  /** all: a row matches every filter; any: at least one. */
  match: z.enum(["all", "any"]).default("all"),
  /** The first sort decides first; default: the last edited first. */
  sorts: z.array(rowSortSchema).max(3, "Sort by at most 3 fields").default([]),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** `next` of the answer before, for the rows after it. */
  cursor: z.string().trim().min(1).max(500).refine(storable, NOT_STORABLE_MESSAGE).optional(),
});
export type RowQuery = z.infer<typeof rowQuerySchema>;

/** A field of a database: its name, its type in the app, and its choices (select, status). */
export const fieldSchema = z.object({
  name: z.string(),
  type: z.string(),
  options: z.array(z.string()),
});
export type Field = z.infer<typeof fieldSchema>;

/** One row: an item of its own (e.g. a Notion page), with its fields as text. */
export const rowSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  /** Last change. */
  date: z.string().nullable(),
  status: z.string().nullable(),
  /** The filled fields besides the title, by name. */
  fields: z.record(z.string(), z.string()),
});
export type Row = z.infer<typeof rowSchema>;

export const rowListSchema = z.object({
  database: z.object({
    id: z.string(),
    title: z.string(),
    url: z.string(),
    source: sourceRefSchema,
    authority: authoritySchema,
  }),
  fields: z.array(fieldSchema),
  rows: z.array(rowSchema),
  /** Send as `cursor` for the rows after these; null when there are no more. */
  next: z.string().nullable(),
});
export type RowList = z.infer<typeof rowListSchema>;

export const contextRequestSchema = z.object({
  topic: z.string().trim().min(2, "Describe the topic").max(500).refine(storable, NOT_STORABLE_MESSAGE),
  sources: sourceListParam,
  /** Results per source. */
  perSource: z.coerce.number().int().min(1).max(10).default(4),
});
export type ContextRequest = z.infer<typeof contextRequestSchema>;

/** Everything Connector knows about a topic, ordered by the source order. */
export const contextResponseSchema = z.object({
  topic: z.string(),
  sections: z.array(
    z.object({
      authority: authoritySchema,
      label: z.string(),
      description: z.string(),
      items: z.array(searchResultSchema),
    }),
  ),
  /** Hints: newer decisions than pages, sources that did not answer. */
  notes: z.array(z.string()),
  sources: z.array(sourceOutcomeSchema),
});
export type ContextResponse = z.infer<typeof contextResponseSchema>;

export const recentQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  sources: sourceListParam,
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type RecentQuery = z.infer<typeof recentQuerySchema>;
export const recentResponseSchema = z.object({
  items: z.array(searchResultSchema),
  sources: z.array(sourceOutcomeSchema),
});
export type RecentResponse = z.infer<typeof recentResponseSchema>;

/**
 * The knowledge source contract of the Support Agent (and other
 * bots): `POST /api/v1/knowledge/search` with a service token.
 */
export const knowledgeSearchSchema = z.object({
  query: z.string().trim().min(1).max(500).refine(storable, NOT_STORABLE_MESSAGE),
  limit: z.coerce.number().int().min(1).max(20).default(6),
});
export const knowledgeResultSchema = z.object({
  title: z.string(),
  url: z.string(),
  text: z.string(),
  section: z.string().nullable(),
});
export const knowledgeResponseSchema = z.object({ results: z.array(knowledgeResultSchema) });
export type KnowledgeResponse = z.infer<typeof knowledgeResponseSchema>;

/**
 * A proposed change to a Handbook page or a new page, made as the person
 * (their linked Handbook account) and submitted for review. Nothing goes
 * live until an editor merges it in Handbook.
 */
export const proposalSchema = z
  .object({
    /** The page to change: its ID from search (`handbook:page:…`). */
    page: z.string().trim().min(1).max(300).optional(),
    edits: z
      .array(z.object({ oldText: z.string().min(1).max(20_000), newText: z.string().max(20_000) }))
      .min(1)
      .max(50)
      .optional(),
    /** Or a new page: the Handbook source's slug (when there are several), space, path, title and Markdown body. */
    newPage: z
      .object({
        space: z
          .string()
          .trim()
          .max(100)
          .regex(/^[a-z0-9][a-z0-9-]*$/, "Use the space's slug, e.g. it"),
        path: z.string().trim().min(1).max(300),
        title: z.string().trim().min(1).max(200),
        body: z.string().max(100_000),
      })
      .optional(),
    source: z.string().max(40).optional(),
    /** The change set's title and why the change is needed (reviewers read it). */
    title: z.string().trim().min(1, "Add a title").max(200),
    description: z.string().trim().min(1, "Say why").max(10_000),
  })
  .refine((value) => (value.page && value.edits) || value.newPage, {
    message: "Give a page with edits, or a new page",
    path: ["page"],
  });
export type Proposal = z.infer<typeof proposalSchema>;
export const proposalResultSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  status: z.string(),
});
export type ProposalResult = z.infer<typeof proposalResultSchema>;
