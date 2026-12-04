import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";
import { HIGHLIGHT_END, HIGHLIGHT_START } from "@connector/shared/api/search";
import { getDb } from "../db/client";
import { activity, items, sources } from "../db/schema";
import { bearerOf, startFakeApp, type FakeApp, type FakeRequest } from "../test/fake-app";
import {
  createAdminToken,
  createSource,
  createToken,
  createUser,
  request,
  resetDatabase,
} from "../test/helpers";
import { setSyncTuningForTests, syncNotion, syncNotionSources, syncSource } from "./notion-sync";
import { administerSource } from "./use";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/*
 * A stand-in for Notion's API: two databases shared with the integration
 * (a wiki and meeting notes), a third that is shared but not chosen in
 * Connector, and one that is not shared at all. Queries apply their filters
 * to the pages, as Notion does, and its search finds the shared tables.
 * Connector reads the pages into its index with the sync (`sync()`).
 */

const WIKI = "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const MEETINGS = "2b3c4d5e-6f7a-48b9-80d1-e2f3a4b5c6d7";
const OTHER = "3c4d5e6f-7a8b-49c0-91e2-f3a4b5c6d7e8";
const UNSHARED = "4d5e6f7a-8b9c-40d1-a2f3-a4b5c6d7e8f9";
/** Each database has one table (data source). */
/** Empty databases, for a source with many. */
const PROJECTS = "5e6f7a8b-9c0d-41e2-b3f4-a5b6c7d8e9f0";
const PARTNERS = "6f7a8b9c-0d1e-42f3-84a5-b6c7d8e9f0a1";
const EVENTS = "7a8b9c0d-1e2f-43a4-95b6-c7d8e9f0a1b2";
const TABLE: Record<string, string> = {
  [WIKI]: "aaaaaaaa-0000-4000-8000-00000000000a",
  [MEETINGS]: "aaaaaaaa-0000-4000-8000-00000000000b",
  [OTHER]: "aaaaaaaa-0000-4000-8000-00000000000c",
  [PROJECTS]: "aaaaaaaa-0000-4000-8000-00000000000d",
  [PARTNERS]: "aaaaaaaa-0000-4000-8000-00000000000e",
  [EVENTS]: "aaaaaaaa-0000-4000-8000-00000000000f",
};

const POLICY = "bbbbbbbb-0000-4000-8000-000000000001";
const OLD_POLICY = "bbbbbbbb-0000-4000-8000-000000000002";
const MEETING = "bbbbbbbb-0000-4000-8000-000000000003";
const OUTSIDE = "bbbbbbbb-0000-4000-8000-000000000004";
const TRASHED = "bbbbbbbb-0000-4000-8000-000000000005";
const MOVED = "bbbbbbbb-0000-4000-8000-000000000006";
const HIDDEN = "bbbbbbbb-0000-4000-8000-000000000007";
/** The table of the database that is not shared. */
const UNSHARED_TABLE = "aaaaaaaa-0000-4000-8000-0000000000ff";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const text = (value: string) => [{ type: "text", plain_text: value }];

type FakePage = {
  id: string;
  database: string;
  edited: string;
  trashed?: boolean;
  /** The page's content as Notion's Markdown; else a paragraph about booking. */
  content?: string;
  /** The database Notion names as its parent, when the table moved there since Connector read it. */
  movedTo?: string;
  properties: Record<string, { id: string; type: string; [key: string]: unknown }>;
};

const PAGES: FakePage[] = [
  {
    id: POLICY,
    database: WIKI,
    edited: daysAgo(40),
    properties: {
      Name: { id: "title", type: "title", title: text("Travel policy") },
      Summary: {
        id: "sum",
        type: "rich_text",
        rich_text: text("How we book trains and hotels for work trips."),
      },
      Status: { id: "sts", type: "status", status: { id: "s1", name: "Published", color: "green" } },
      Owner: { id: "own", type: "people", people: [{ object: "user", id: "u1", name: "Rita Reader" }] },
      Related: { id: "rel", type: "relation", relation: [{ id: OLD_POLICY }], has_more: false },
    },
  },
  {
    id: OLD_POLICY,
    database: WIKI,
    edited: daysAgo(90),
    properties: {
      Name: { id: "title", type: "title", title: text("Expenses") },
      Summary: { id: "sum", type: "rich_text", rich_text: text("Claim travel costs within a month.") },
      Status: { id: "sts", type: "status", status: { id: "s2", name: "Draft", color: "gray" } },
    },
  },
  {
    id: MEETING,
    database: MEETINGS,
    edited: daysAgo(1),
    properties: {
      Title: { id: "title", type: "title", title: text("Team meeting") },
      Notes: {
        id: "nts",
        type: "rich_text",
        rich_text: text("We agreed on the travel budget for the spring."),
      },
      Date: { id: "dat", type: "date", date: { start: "2026-11-20", end: null } },
    },
    content:
      "## Buchhaltung\n\nAb Dezember reicht jede und jeder Rechnungen innerhalb von 30 Tagen bei der Buchhaltung ein.",
  },
  {
    id: OUTSIDE,
    database: OTHER,
    edited: daysAgo(1),
    properties: {
      Name: { id: "title", type: "title", title: text("Travel salaries") },
      Notes: { id: "nts", type: "rich_text", rich_text: text("Not for everyone.") },
    },
  },
  {
    id: TRASHED,
    database: WIKI,
    edited: daysAgo(2),
    trashed: true,
    properties: { Name: { id: "title", type: "title", title: text("Old travel policy") } },
  },
  {
    id: MOVED,
    database: WIKI,
    movedTo: OTHER,
    edited: daysAgo(3),
    properties: { Name: { id: "title", type: "title", title: text("Travel allowances") } },
  },
  {
    id: HIDDEN,
    database: UNSHARED,
    edited: daysAgo(1),
    properties: { Name: { id: "title", type: "title", title: text("Travel secrets") } },
  },
];

/** The databases Notion's search finds for the integration, and when each changed last. */
const SHARED_EDITED: Record<string, number> = {
  [MEETINGS]: 0,
  [WIKI]: 1,
  [OTHER]: 2,
  [PROJECTS]: 3,
  [PARTNERS]: 4,
  [EVENTS]: 5,
};
/** More shared databases, edited long ago, for a workspace that shares many. */
let fillers = 0;
const filler = (index: number) => {
  const hex = index.toString(16).padStart(12, "0");
  return { database: `f0000000-0000-4000-8000-${hex}`, table: `e0000000-0000-4000-8000-${hex}` };
};
/** Wiki has a second table, edited long before every other shared table. */
let wikiArchive = false;
const WIKI_ARCHIVE = "aaaaaaaa-0000-4000-8000-0000000000ef";
/** Tables Notion stopped sharing with the integration after Connector read them. */
const revoked = new Set<string>();
/** Tables moved to another database after Connector read them: table → database. */
const moved = new Map<string, string>();
/** Pages edited or trashed in Notion after Connector read them: page → what changed. */
const edits = new Map<string, Partial<FakePage>>();
const pagesNow = () => PAGES.map((page) => ({ ...page, ...edits.get(page.id) }));
/** Notion's search answers at most this many results at once. */
const SEARCH_PAGE = 10;
/** The integration may not read the workspace's people. */
let peopleRefused = false;
/** Page reads Notion still limits (HTTP 429). */
let limited = 0;
/** Called at each page read. */
let onMarkdown: (() => void) | undefined;
/** Pages whose content Notion fails to give (HTTP 500). */
const broken = new Set<string>();
/** Databases Notion's search leaves out, though they are still shared. */
const unlisted = new Set<string>();

const PROPERTIES: Record<
  string,
  Record<string, { id: string; name: string; type: string; [key: string]: unknown }>
> = {
  [WIKI]: {
    Name: { id: "title", name: "Name", type: "title" },
    Summary: { id: "sum", name: "Summary", type: "rich_text" },
    Status: {
      id: "sts",
      name: "Status",
      type: "status",
      status: {
        options: [
          { id: "s1", name: "Published", color: "green" },
          { id: "s2", name: "Draft", color: "gray" },
        ],
        groups: [],
      },
    },
    Owner: { id: "own", name: "Owner", type: "people" },
    Related: { id: "rel", name: "Related", type: "relation" },
  },
  [MEETINGS]: {
    Title: { id: "title", name: "Title", type: "title" },
    Notes: { id: "nts", name: "Notes", type: "rich_text" },
    Date: { id: "dat", name: "Date", type: "date" },
  },
  [OTHER]: {
    Name: { id: "title", name: "Name", type: "title" },
    Notes: { id: "nts", name: "Notes", type: "rich_text" },
  },
};
const TITLES: Record<string, string> = {
  [WIKI]: "Wiki",
  [MEETINGS]: "Meeting notes",
  [OTHER]: "Salaries",
  [PROJECTS]: "Projects",
  [PARTNERS]: "Partners",
  [EVENTS]: "Events",
};

const notFound = {
  status: 404,
  json: { object: "error", status: 404, code: "object_not_found", message: "Could not find it." },
};

function pageJson(page: FakePage) {
  return {
    object: "page",
    id: page.id,
    url: `https://www.notion.so/${page.id.replaceAll("-", "")}`,
    last_edited_time: page.edited,
    in_trash: page.trashed ?? false,
    is_archived: false,
    parent: {
      type: "data_source_id",
      data_source_id: TABLE[page.database] ?? UNSHARED_TABLE,
      database_id: page.movedTo ?? page.database,
    },
    properties: page.properties,
  };
}

function dataSourceJson(database: string) {
  const number = Object.keys(TABLE).includes(database) ? null : Number.parseInt(database.slice(-12), 16);
  return {
    object: "data_source",
    id: number === null ? TABLE[database] : filler(number).table,
    title: text(number === null ? TITLES[database]! : `Filler ${number}`),
    url: `https://www.notion.so/${database.replaceAll("-", "")}`,
    last_edited_time: daysAgo(number === null ? (SHARED_EDITED[database] ?? 9) : 100 + number),
    in_trash: false,
    parent: { type: "database_id", database_id: database },
    properties: PROPERTIES[database] ?? { Name: { id: "title", name: "Name", type: "title" } },
  };
}

/** What Notion's search finds: the shared tables, edited last first, and some that do not count. */
function sharedSources() {
  return [
    ...Object.keys(SHARED_EDITED),
    ...Array.from({ length: fillers }, (_, index) => filler(index + 1).database),
  ]
    .filter((database) => !unlisted.has(database))
    .map(dataSourceJson)
    .concat([
      // In the trash, and synced from another app (no database).
      {
        ...dataSourceJson(WIKI),
        id: UNSHARED_TABLE,
        parent: { type: "database_id", database_id: UNSHARED },
        in_trash: true,
        last_edited_time: daysAgo(0),
      },
      {
        ...dataSourceJson(PROJECTS),
        id: "aaaaaaaa-0000-4000-8000-0000000000ee",
        parent: { type: "data_source_id", data_source_id: TABLE[PROJECTS]! } as never,
      },
      ...(wikiArchive
        ? [
            {
              ...dataSourceJson(WIKI),
              id: WIKI_ARCHIVE,
              title: text("Wiki archive"),
              last_edited_time: daysAgo(400),
            },
          ]
        : []),
    ])
    .sort((a, b) => b.last_edited_time.localeCompare(a.last_edited_time));
}

/** Notion's filters on the fake pages: compound groups, text, status, people and empty checks, last edited. */
function matches(page: FakePage, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true;
  if (Array.isArray(filter.or))
    return filter.or.some((part) => matches(page, part as Record<string, unknown>));
  if (Array.isArray(filter.and))
    return filter.and.every((part) => matches(page, part as Record<string, unknown>));
  if (filter.timestamp === "last_edited_time") {
    const condition = filter.last_edited_time as { on_or_after?: string; past_week?: object };
    return page.edited >= (condition.past_week ? daysAgo(7) : condition.on_or_after!);
  }
  const property = Object.values(page.properties).find((candidate) => candidate.id === filter.property);
  const condition = property ? (filter[property.type] as Record<string, unknown> | undefined) : undefined;
  if (!property || !condition) return false;
  const value = property[property.type];
  if (condition.is_not_empty) return Array.isArray(value) ? value.length > 0 : Boolean(value);
  if (property.type === "status") return (value as { name: string } | null)?.name === condition.equals;
  if (property.type === "people")
    return (value as { id: string }[]).some((person) => person.id === condition.contains);
  const plainText = (value as { plain_text: string }[]).map((part) => part.plain_text).join("");
  return plainText.toLowerCase().includes(String(condition.contains).toLowerCase());
}

/** A part of a list, from `start_cursor` (an index here), as Notion pages its answers. */
function part<T>(items: T[], body: Record<string, unknown>, most = 100) {
  const start = Number(body.start_cursor ?? 0);
  const size = Math.min(most, Number(body.page_size ?? 100));
  const end = start + size;
  return {
    object: "list",
    results: items.slice(start, end),
    has_more: end < items.length,
    next_cursor: end < items.length ? String(end) : null,
  };
}

let notion: FakeApp;
const queries: { table: string; body: Record<string, unknown>; at: number }[] = [];

function answer(req: FakeRequest) {
  if (bearerOf(req) !== "ntn_secret")
    return {
      status: 401,
      json: { object: "error", status: 401, code: "unauthorized", message: "API token is invalid." },
    };
  if (req.headers["notion-version"] !== "2026-03-11")
    return {
      status: 400,
      json: { object: "error", status: 400, code: "missing_version", message: "No version" },
    };
  let match = /^\/v1\/databases\/([0-9a-f-]+)$/.exec(req.path);
  if (match && TITLES[match[1]!] && !revoked.has(match[1]!)) {
    const id = match[1]!;
    return {
      json: {
        object: "database",
        id,
        title: text(TITLES[id]!),
        data_sources: [
          { id: TABLE[id], name: TITLES[id] },
          ...(id === WIKI && wikiArchive ? [{ id: WIKI_ARCHIVE, name: "Archive" }] : []),
        ],
      },
    };
  }
  if (req.path === "/v1/search" && req.method === "POST") {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    return { json: part(sharedSources(), body, SEARCH_PAGE) };
  }
  if (req.path === "/v1/users") {
    if (peopleRefused)
      return {
        status: 403,
        json: {
          object: "error",
          status: 403,
          code: "restricted_resource",
          message: "Insufficient permissions.",
        },
      };
    return {
      json: {
        object: "list",
        results: [
          { object: "user", id: "u1", name: "Rita Reader", type: "person" },
          { object: "user", id: "u2", name: "Ravi Reader", type: "person" },
          { object: "user", id: "u3", name: null, type: "bot" },
          ...Array.from({ length: 11 }, (_, index) => ({
            object: "user",
            id: `s${index + 1}`,
            name: `Sam Smith ${index + 1}`,
            type: "person",
          })),
        ],
        has_more: false,
        next_cursor: null,
      },
    };
  }
  match = /^\/v1\/data_sources\/([0-9a-f-]+)(\/query)?$/.exec(req.path);
  const database = match
    ? (Object.keys(TABLE).find((id) => TABLE[id] === match![1]) ??
      (match[1] === WIKI_ARCHIVE ? WIKI : undefined) ??
      (match[1]!.startsWith("e0000000") ? match[1]!.replace(/^e/, "f") : undefined))
    : undefined;
  if (match && revoked.has(match[1]!)) {
    return {
      status: 404,
      json: {
        object: "error",
        status: 404,
        code: "object_not_found",
        message: "Could not find data source.",
      },
    };
  }
  if (match && database && !match[2]) {
    const json = { ...dataSourceJson(database), id: match[1]! };
    const now = moved.get(match[1]!);
    return {
      json: now ? { ...json, parent: { type: "database_id", database_id: now } } : json,
    };
  }
  if (match && database && req.method === "POST") {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    if (body.start_cursor !== undefined && !/^\d+$/.test(String(body.start_cursor)))
      return {
        status: 400,
        json: {
          object: "error",
          status: 400,
          code: "validation_error",
          message: "start_cursor is not valid.",
        },
      };
    queries.push({ table: match[1]!, body, at: Date.now() });
    const results = pagesNow()
      .filter(
        (page) =>
          page.database === database &&
          !page.trashed &&
          matches(page, body.filter as Record<string, unknown>),
      )
      .sort((a, b) => b.edited.localeCompare(a.edited));
    return { json: part(results.map(pageJson), body) };
  }
  match = /^\/v1\/pages\/([0-9a-f-]+)(\/markdown)?$/.exec(req.path);
  const page = match ? pagesNow().find((candidate) => candidate.id === match![1]) : undefined;
  if (page && match![2]) {
    onMarkdown?.();
    if (broken.has(page.id)) {
      return {
        status: 500,
        json: {
          object: "error",
          status: 500,
          code: "internal_server_error",
          message: "Something went wrong.",
        },
      };
    }
    if (limited > 0) {
      limited -= 1;
      return {
        status: 429,
        json: { object: "error", status: 429, code: "rate_limited", message: "Rate limited." },
      };
    }
    return {
      json: {
        object: "page_markdown",
        id: page.id,
        markdown: page.content ?? "## Booking\n\nBook trains at least two weeks ahead.",
        truncated: false,
        unknown_block_ids: [],
      },
    };
  }
  if (page) return { json: pageJson(page) };
  return notFound;
}

beforeAll(async () => {
  notion = await startFakeApp(answer);
  setSyncTuningForTests({ spacingMs: 0, retryAfterMs: [0, 0] });
});
afterAll(() => notion.close());

async function connect(
  databases: unknown[],
  options: { secret?: string; accessGroups?: string[]; serviceAccess?: boolean } = {},
) {
  return createSource({
    kind: "notion",
    slug: "notion",
    name: "Notion",
    config: { baseUrl: "https://www.notion.so/example-org", databases, apiUrl: notion.url },
    secret: { integrationSecret: options.secret ?? "ntn_secret" },
    accessGroups: options.accessGroups,
    serviceAccess: options.serviceAccess,
  });
}

/** A source that finds every database shared with the integration. */
async function connectShared(
  options: {
    authority?: string;
    databases?: unknown[];
    accessGroups?: string[];
    serviceAccess?: boolean;
  } = {},
) {
  return createSource({
    kind: "notion",
    slug: "notion",
    name: "Notion",
    config: {
      baseUrl: "https://www.notion.so/example-org",
      allShared: true,
      sharedAuthority: options.authority ?? "knowledge",
      databases: options.databases ?? [],
      apiUrl: notion.url,
    },
    secret: { integrationSecret: "ntn_secret" },
    accessGroups: options.accessGroups,
    serviceAccess: options.serviceAccess,
  });
}

const itemPath = (id: string) => `/api/v1/items/${encodeURIComponent(id)}`;
const searches = () => notion.requests.filter((req) => req.path === "/v1/search");
const markdowns = () => notion.requests.filter((req) => req.path.endsWith("/markdown"));
/** The tables in Connector's index. */
const storedTables = async () =>
  (await getDb().select({ type: items.type, externalId: items.externalId }).from(items))
    .filter((item) => item.type === "database")
    .map((item) => item.externalId);

/** The worker's sync of the Notion source, as it is now. */
async function sync() {
  const [row] = await getDb().select().from(sources).where(eq(sources.kind, "notion"));
  await syncSource(getDb(), row!);
}

const NOTION_CONFIG = (databases: unknown[]) => ({
  baseUrl: "https://www.notion.so/example-org",
  databases,
  apiUrl: notion.url,
});

/** The source as the status page shows it. */
async function health() {
  const admin = await createUser({ isAdmin: true });
  const status = await request("GET", "/api/v1/admin/status", { userId: admin.id });
  return {
    source: status.body.sources[0],
    problems: status.body.problems.filter((problem: { area: string }) => problem.area === "source"),
  };
}

/** IDs of a person's search results. */
async function found(userId: string, q: string): Promise<string[]> {
  const response = await request("GET", `/api/v1/search?q=${encodeURIComponent(q)}`, { userId });
  return response.body.results.map((result: { id: string }) => result.id);
}

const unmarked = (text: string) => text.replaceAll(HIGHLIGHT_START, "").replaceAll(HIGHLIGHT_END, "");

describe("Notion", () => {
  beforeEach(async () => {
    await resetDatabase();
    queries.length = 0;
    fillers = 0;
    wikiArchive = false;
    revoked.clear();
    moved.clear();
    edits.clear();
    peopleRefused = false;
    limited = 0;
    onMarkdown = undefined;
    broken.clear();
    unlisted.clear();
    notion.requests.length = 0;
  });

  it("lets admins connect several databases by link or ID and checks each", async () => {
    const admin = await createUser({ isAdmin: true });
    const created = await request("POST", "/api/v1/admin/sources", {
      userId: admin.id,
      body: {
        kind: "notion",
        slug: "notion",
        name: "Notion",
        config: {
          databases: [
            {
              id: `https://www.notion.so/example-org/Wiki-${WIKI.replaceAll("-", "")}?v=0123456789abcdef0123456789abcdef`,
            },
            { id: MEETINGS.replaceAll("-", "").toUpperCase(), authority: "history" },
          ],
          apiUrl: notion.url,
        },
        secret: { integrationSecret: "ntn_wrong" },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      kind: "notion",
      config: {
        baseUrl: "https://www.notion.so",
        databases: [
          { id: WIKI, authority: "knowledge" },
          { id: MEETINGS, authority: "history" },
        ],
        apiUrl: notion.url,
      },
      secrets: { integrationSecret: "…rong" },
      webhookUrl: null,
    });
    const id = created.body.id as string;
    const check = () => request("POST", `/api/v1/admin/sources/${id}/check`, { userId: admin.id });

    expect((await check()).body).toEqual({
      ok: false,
      message: "Notion refused the credentials: API token is invalid.",
    });
    await request("PATCH", `/api/v1/admin/sources/${id}`, {
      userId: admin.id,
      body: { secret: { integrationSecret: "ntn_secret" } },
    });
    expect((await check()).body).toEqual({
      ok: true,
      message: "Reached Notion; searching Wiki, Meeting notes",
    });

    // A database the integration may not read fails the check, by its ID.
    const changed = await request("PATCH", `/api/v1/admin/sources/${id}`, {
      userId: admin.id,
      body: {
        config: { ...created.body.config, databases: [...created.body.config.databases, { id: UNSHARED }] },
      },
    });
    expect(changed.body.secrets).toEqual({ integrationSecret: "…cret" });
    expect((await check()).body).toEqual({
      ok: false,
      message: `Notion has no database ${UNSHARED} for the integration: share the database with it, or check its link`,
    });

    // Bad settings are field errors.
    const bad = await request("PATCH", `/api/v1/admin/sources/${id}`, {
      userId: admin.id,
      body: { config: { databases: [{ id: "not a link" }, { id: WIKI }, { id: WIKI }] } },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toMatchObject({
      "config.databases.0.id": "Paste the database's link or ID",
    });
    const none = await request("PATCH", `/api/v1/admin/sources/${id}`, {
      userId: admin.id,
      body: { config: { databases: [] } },
    });
    expect(none.body.error.fields).toEqual({ "config.databases": "Add a database" });

    // A new API address drops the secret: it is not sent anywhere unasked.
    const moved = await request("PATCH", `/api/v1/admin/sources/${id}`, {
      userId: admin.id,
      body: { config: { ...created.body.config, apiUrl: "https://notion-proxy.example.org" } },
    });
    expect(moved.body.secrets).toEqual({});
  });

  it("finds pages of the chosen databases by their words, each at its level, and only those", async () => {
    await connect([
      { id: WIKI, authority: "knowledge" },
      { id: MEETINGS, authority: "history" },
    ]);
    const rita = await createUser();
    // Nothing until the worker has read Notion.
    expect(await found(rita.id, "travel")).toEqual([]);
    await sync();
    const asked = notion.requests.length;
    const response = await request("GET", "/api/v1/search?q=the%20travel%20policy", { userId: rita.id });
    expect(response.status).toBe(200);
    // The page with both words first, then the pages with one; "the" is too common to count.
    expect(response.body.results[0]).toEqual({
      id: `notion:page:${POLICY}`,
      title: "Travel policy",
      url: `https://www.notion.so/${POLICY.replaceAll("-", "")}`,
      snippet: "How we book trains and hotels for work trips.",
      type: "page",
      source: { slug: "notion", name: "Notion", kind: "notion" },
      authority: "knowledge",
      date: expect.any(String),
      status: "Published",
    });
    expect(response.body.sources).toEqual([expect.objectContaining({ slug: "notion", ok: true, count: 3 })]);

    const travel = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    // The database outside the source, a page whose table moved to another database,
    // the trashed page and the page of a database Notion does not share never appear.
    expect(
      travel.body.results.map((result: { id: string; authority: string }) => [result.id, result.authority]),
    ).toEqual([
      [`notion:page:${POLICY}`, "knowledge"],
      [`notion:page:${MEETING}`, "history"],
      [`notion:page:${OLD_POLICY}`, "knowledge"],
    ]);
    const meeting = travel.body.results.find(
      (result: { id: string }) => result.id === `notion:page:${MEETING}`,
    );
    expect(unmarked(meeting.snippet)).toContain("agreed on the travel budget for the spring");
    // Searches ask the index, not Notion.
    expect(notion.requests).toHaveLength(asked);
  });

  it("answers a question with the page whose text has the answer, in German too", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }], { serviceAccess: true });
    await sync();
    const rita = await createUser();
    const question = "Wie sollen Rechnungen eingereicht werden?";
    const response = await request("GET", `/api/v1/search?q=${encodeURIComponent(question)}`, {
      userId: rita.id,
    });
    expect(response.body.results.map((result: { id: string }) => result.id)).toEqual([
      `notion:page:${MEETING}`,
    ]);
    // The snippet shows where the page answers, not its summary.
    expect(unmarked(response.body.results[0].snippet)).toContain(
      "Rechnungen innerhalb von 30 Tagen bei der Buchhaltung",
    );

    // The Support Agent's knowledge source gets the page's text, with its link.
    const token = await createAdminToken("service", "Support Agent");
    const knowledge = await request("POST", "/api/v1/knowledge/search", { token, body: { query: question } });
    expect(knowledge.status).toBe(200);
    expect(knowledge.body.results).toEqual([
      {
        title: "Team meeting",
        url: `https://www.notion.so/${MEETING.replaceAll("-", "")}`,
        text: expect.stringContaining("reicht jede und jeder Rechnungen innerhalb von 30 Tagen"),
        section: "Notion",
      },
    ]);
  });

  it("reads pages of the chosen databases in full from the index, and no others", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    // Connector read the content of each page of the databases, and of no other page.
    expect(markdowns().map((req) => req.path)).toEqual(
      expect.arrayContaining([POLICY, OLD_POLICY, MEETING].map((id) => `/v1/pages/${id}/markdown`)),
    );
    expect(markdowns()).toHaveLength(3);
    expect(markdowns()[0]!.url.searchParams.get("markdown_version")).toBe("v2");
    const asked = notion.requests.length;

    const rita = await createUser();
    const read = (id: string) =>
      request("GET", `/api/v1/items/${encodeURIComponent(`notion:page:${id}`)}`, { userId: rita.id });
    const policy = await read(POLICY);
    expect(policy.status).toBe(200);
    expect(policy.body).toMatchObject({
      id: `notion:page:${POLICY}`,
      title: "Travel policy",
      url: `https://www.notion.so/${POLICY.replaceAll("-", "")}`,
      authority: "knowledge",
      status: "Published",
      metadata: { database: "Wiki" },
      related: [{ id: `notion:database:${TABLE[WIKI]}`, title: "Wiki", relation: "database" }],
    });
    expect(policy.body.text).toBe(
      [
        "# Travel policy",
        "",
        "- **Summary:** How we book trains and hotels for work trips.",
        "- **Status:** Published",
        "- **Owner:** Rita Reader",
        "",
        "## Booking",
        "",
        "Book trains at least two weeks ahead.",
      ].join("\n"),
    );

    // A page of another database, a trashed page, a moved page and an unknown one are not found.
    for (const id of [OUTSIDE, TRASHED, MOVED, "cccccccc-0000-4000-8000-000000000000", "not-an-id"]) {
      expect((await read(id)).status, id).toBe(404);
    }
    expect(notion.requests).toHaveLength(asked);
  });

  it("keeps reading the databases that answer when one fails, and says which failed", async () => {
    await connect([{ id: WIKI }, { id: UNSHARED }]);
    await sync();
    const rita = await createUser();
    expect(await found(rita.id, "travel")).toEqual([`notion:page:${POLICY}`, `notion:page:${OLD_POLICY}`]);
    const { source } = await health();
    expect(source).toMatchObject({
      delivery: "sync",
      state: "failing",
      status: {
        ok: false,
        message: `Notion has no database ${UNSHARED} for the integration: share the database with it, or check its link`,
      },
    });
  });

  it("keeps what it read when Notion refuses the integration later, not a database Notion no longer has", async () => {
    const notionSource = await connect([{ id: WIKI }]);
    await sync();
    const admin = await createUser({ isAdmin: true });
    await request("PATCH", `/api/v1/admin/sources/${notionSource.id}`, {
      userId: admin.id,
      body: { secret: { integrationSecret: "ntn_wrong" } },
    });
    await sync();
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    expect(response.body.results.map((result: { id: string }) => result.id)).toEqual([
      `notion:page:${POLICY}`,
      `notion:page:${OLD_POLICY}`,
    ]);
    expect(response.body.sources).toEqual([expect.objectContaining({ slug: "notion", ok: true })]);
    expect((await health()).source).toMatchObject({
      state: "failing",
      status: { ok: false, message: "Notion refused the credentials: API token is invalid." },
    });

    // Notion no longer has the source's only database: its pages go.
    await request("PATCH", `/api/v1/admin/sources/${notionSource.id}`, {
      userId: admin.id,
      body: { secret: { integrationSecret: "ntn_secret" } },
    });
    revoked.add(WIKI);
    await sync();
    expect(await found(rita.id, "travel")).toEqual([]);
    expect((await health()).source.status).toMatchObject({
      ok: false,
      message: `Notion has no database ${WIKI} for the integration: share the database with it, or check its link`,
    });
  });

  it("reads only new and changed pages again, and removes what Notion no longer has", async () => {
    const notionSource = await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    await sync();
    expect(markdowns()).toHaveLength(3);

    // Someone renames the policy, and moves Expenses to the trash.
    edits.set(POLICY, {
      edited: new Date(Date.now() - 10 * 60_000).toISOString(),
      properties: {
        ...PAGES[0]!.properties,
        Name: { id: "title", type: "title", title: text("Train travel") },
      },
    });
    edits.set(OLD_POLICY, { trashed: true });
    await sync();
    expect(
      markdowns()
        .slice(3)
        .map((req) => req.path),
    ).toEqual([`/v1/pages/${POLICY}/markdown`]);
    const rita = await createUser();
    expect((await found(rita.id, "train travel"))[0]).toBe(`notion:page:${POLICY}`);
    expect(await found(rita.id, "expenses")).toEqual([]);

    // Notion gives edit times to the minute: a page edited just now is read again at the next sync.
    edits.set(MEETING, { edited: new Date().toISOString() });
    await sync();
    await sync();
    expect(markdowns().filter((req) => req.path === `/v1/pages/${MEETING}/markdown`)).toHaveLength(3);

    // A database taken out of the source: its pages go from searches at once, from the index at the next sync.
    const admin = await createUser({ isAdmin: true });
    await request("PATCH", `/api/v1/admin/sources/${notionSource.id}`, {
      userId: admin.id,
      body: { config: NOTION_CONFIG([{ id: WIKI }]) },
    });
    expect(await found(rita.id, "meeting")).toEqual([]);
    await sync();
    const left = await getDb().select({ type: items.type, externalId: items.externalId }).from(items);
    expect(left.map((item) => `${item.type}:${item.externalId}`).sort()).toEqual(
      [`database:${TABLE[WIKI]}`, `page:${POLICY}`].sort(),
    );
  });

  it("shows on the status page that Connector is reading Notion, and then what it read", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    const before = await health();
    expect(before.source).toMatchObject({
      delivery: "sync",
      state: "waiting",
      items: 0,
      lastDeliveryAt: null,
    });
    expect(before.problems).toEqual([
      expect.objectContaining({
        severity: "warning",
        title: "Connector is reading Notion for the first time",
      }),
    ]);
    await sync();
    const after = await health();
    expect(after.source).toMatchObject({
      state: "ok",
      items: 5,
      lastDeliveryAt: expect.any(String),
      status: { ok: true, message: "Read 3 pages of Wiki, Meeting notes" },
    });
    expect(after.problems).toEqual([]);
  });

  it("syncs a source when it is due, and goes on where a sync stopped", async () => {
    const notionSource = await connect([{ id: WIKI }, { id: MEETINGS }]);
    // A sync whose time ran out before it read a page.
    const [row] = await getDb().select().from(sources);
    const cut = await administerSource(
      getDb(),
      row!,
      (_adapter, context) => syncNotion(context, Date.now()),
      "sync",
    );
    expect(cut).toMatchObject({ ok: true, value: { complete: false, pages: 3, read: 0, left: 3 } });
    expect(markdowns()).toHaveLength(0);

    // The worker's next run reads them; then the source is not due for NOTION_SYNC_MINUTES…
    expect(await syncNotionSources(getDb())).toBe(1);
    expect(markdowns()).toHaveLength(3);
    expect(await syncNotionSources(getDb())).toBe(0);
    // …unless an admin changes it,
    const admin = await createUser({ isAdmin: true });
    await request("PATCH", `/api/v1/admin/sources/${notionSource.id}`, {
      userId: admin.id,
      body: { name: "Notion wiki" },
    });
    expect(await syncNotionSources(getDb())).toBe(1);
    // or the minutes passed.
    await getDb()
      .update(sources)
      .set({
        lastDeliveryAt: new Date(Date.now() - 6 * 60_000),
        updatedAt: new Date(Date.now() - 7 * 60_000),
      });
    expect(await syncNotionSources(getDb())).toBe(1);
    // A source switched off is not read.
    await getDb().update(sources).set({ enabled: false, lastDeliveryAt: null });
    expect(await syncNotionSources(getDb())).toBe(0);
  });

  it("keeps a database's other tables when Notion no longer has one of them", async () => {
    wikiArchive = true;
    await connect([{ id: WIKI }]);
    await sync();
    expect(await storedTables()).toContain(WIKI_ARCHIVE);
    revoked.add(WIKI_ARCHIVE);
    await sync();
    const rita = await createUser();
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    expect(await storedTables()).toEqual([TABLE[WIKI]]);
  });

  it("keeps a page whose content Notion does not give with its properties, and reads it again", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    broken.add(POLICY);
    // PostgreSQL stores no NUL character: the page keeps the rest of its text.
    edits.set(OLD_POLICY, { content: "## Receipts\n\nReceipts\u0000 go to the accounting team." });
    await sync();
    expect((await health()).source).toMatchObject({
      state: "failing",
      status: { ok: false, message: "Notion answered HTTP 500: Something went wrong." },
    });
    const rita = await createUser();
    expect((await found(rita.id, "travel policy"))[0]).toBe(`notion:page:${POLICY}`);
    const expenses = await request("GET", itemPath(`notion:page:${OLD_POLICY}`), { userId: rita.id });
    expect(expenses.body.text).toContain("Receipts go to the accounting team.");

    // Still no content: the source works, and says so.
    await sync();
    expect((await health()).source).toMatchObject({
      state: "ok",
      status: {
        ok: true,
        message:
          "Read 3 pages of Wiki, Meeting notes. Notion did not give the content of 1 page: Connector reads it again next time",
      },
    });
    broken.clear();
    await sync();
    const policy = await request("GET", itemPath(`notion:page:${POLICY}`), { userId: rita.id });
    expect(policy.body.text).toContain("Book trains at least two weeks ahead.");
    expect((await health()).source.status.message).toBe("Read 3 pages of Wiki, Meeting notes");
  });

  it("keeps a shared database Notion's search leaves out until Notion says it is gone", async () => {
    wikiArchive = true;
    await connectShared();
    await sync();
    const rita = await createUser();
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    expect(await storedTables()).toContain(WIKI_ARCHIVE);
    // Notion's search lags: it leaves out one of Wiki's tables, then Wiki; both are still shared.
    wikiArchive = false;
    await sync();
    expect(await storedTables()).toContain(WIKI_ARCHIVE);
    unlisted.add(WIKI);
    await sync();
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    expect(await storedTables()).toContain(WIKI_ARCHIVE);
    // An answer without databases removes nothing Notion still has.
    for (const database of Object.keys(SHARED_EDITED)) unlisted.add(database);
    await sync();
    expect((await health()).source.status).toMatchObject({
      ok: false,
      message: "Notion shares no databases with the integration: share them with it in Notion",
    });
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    // Notion no longer shares Wiki.
    unlisted.clear();
    unlisted.add(WIKI);
    revoked.add(TABLE[WIKI]!);
    revoked.add(WIKI_ARCHIVE);
    await sync();
    expect(await found(rita.id, "travel policy")).not.toContain(`notion:page:${POLICY}`);
    expect(await storedTables()).not.toContain(WIKI_ARCHIVE);
    expect(await found(rita.id, "meeting")).toContain(`notion:page:${MEETING}`);
  });

  it("keeps the pages edited last of all databases when there are more than a source may have", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    const rita = await createUser();
    expect(await found(rita.id, "expenses")).toEqual([`notion:page:${OLD_POLICY}`]);
    setSyncTuningForTests({ maxPages: 2 });
    try {
      await sync();
    } finally {
      setSyncTuningForTests({ maxPages: 10_000 });
    }
    // The meeting of yesterday stays, though its database comes second; Expenses, edited longest ago, goes.
    expect(await found(rita.id, "team meeting")).toContain(`notion:page:${MEETING}`);
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    expect(await found(rita.id, "expenses")).toEqual([]);
    expect((await health()).source.status.message).toBe(
      "Read 2 pages of Wiki, Meeting notes. There are more pages: Connector keeps the 2 edited last",
    );
  });

  it("stops at once when the worker stops, and the next run goes on", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS }]);
    const stop = new AbortController();
    onMarkdown = () => stop.abort();
    const [row] = await getDb().select().from(sources);
    await syncSource(getDb(), row!, stop.signal);
    // It ended the read under way, kept the tables it had stored, and recorded nothing.
    expect(markdowns()).toHaveLength(1);
    expect((await health()).source).toMatchObject({ state: "waiting", status: null, items: 2 });
    expect(await syncNotionSources(getDb(), stop.signal)).toBe(0);
    onMarkdown = undefined;
    expect(await syncNotionSources(getDb())).toBe(1);
    expect(markdowns()).toHaveLength(4);
    expect((await health()).source).toMatchObject({ state: "ok", items: 5 });
  });

  it("asks Notion one request after another, apart, and again when Notion limits it", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS }]);
    limited = 1;
    setSyncTuningForTests({ spacingMs: 100 });
    try {
      await sync();
    } finally {
      setSyncTuningForTests({ spacingMs: 0 });
    }
    expect(queries).toHaveLength(2);
    expect(queries[1]!.at - queries[0]!.at).toBeGreaterThanOrEqual(95);
    // The first page read was limited: Connector read it again, and then the others.
    const reads = markdowns().map((req) => req.path);
    expect(reads).toHaveLength(4);
    expect(reads[1]).toBe(reads[0]);
    expect((await health()).source).toMatchObject({
      state: "ok",
      items: 5,
      status: { ok: true, message: "Read 3 pages of Wiki, Meeting notes" },
    });
  });

  it("lists recent changes of the chosen databases, newest first", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    const asked = notion.requests.length;
    const rita = await createUser();
    const recent = async (days: number) =>
      (await request("GET", `/api/v1/recent?days=${days}`, { userId: rita.id })).body.items.map(
        (item: { id: string }) => item.id,
      );
    expect(await recent(7)).toEqual([`notion:page:${MEETING}`]);
    // Pages only: the databases' own changes do not count.
    expect(await recent(60)).toEqual([`notion:page:${MEETING}`, `notion:page:${POLICY}`]);
    expect(notion.requests).toHaveLength(asked);
  });

  it("is open only to its access groups", async () => {
    await connect([{ id: WIKI }], { accessGroups: ["/staff"] });
    await sync();
    const asked = notion.requests.length;
    const outsider = await createUser();
    const member = await createUser({ signInGroups: ["/staff"] });
    expect(await found(outsider.id, "travel")).toEqual([]);
    expect(await found(member.id, "travel")).toEqual([`notion:page:${POLICY}`, `notion:page:${OLD_POLICY}`]);
    expect(
      (
        await request("GET", `/api/v1/items/${encodeURIComponent(`notion:page:${POLICY}`)}`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(404);
    expect(notion.requests).toHaveLength(asked);
  });

  it("finds every database shared with the integration, each at the level chosen unless named", async () => {
    const admin = await createUser({ isAdmin: true });
    const created = await request("POST", "/api/v1/admin/sources", {
      userId: admin.id,
      body: {
        kind: "notion",
        slug: "notion",
        name: "Notion",
        config: {
          allShared: true,
          sharedAuthority: "library",
          databases: [{ id: MEETINGS, authority: "history" }],
          apiUrl: notion.url,
        },
        secret: { integrationSecret: "ntn_secret" },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.config).toMatchObject({ allShared: true, sharedAuthority: "library" });
    const check = await request("POST", `/api/v1/admin/sources/${created.body.id}/check`, {
      userId: admin.id,
    });
    // The named database first, then the others edited last first; trashed and synced tables do not count.
    expect(check.body).toEqual({
      ok: true,
      message: "Reached Notion; searching Meeting notes, Wiki, Salaries, Projects, Partners, Events",
    });
    expect(JSON.parse(searches()[0]!.body)).toEqual({
      filter: { property: "object", value: "data_source" },
      sort: { timestamp: "last_edited_time", direction: "descending" },
      page_size: 100,
    });

    await sync();
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    expect(
      response.body.results.map((result: { id: string; authority: string }) => [result.id, result.authority]),
    ).toEqual([
      [`notion:page:${OUTSIDE}`, "library"],
      [`notion:page:${POLICY}`, "library"],
      [`notion:page:${MEETING}`, "history"],
      [`notion:page:${OLD_POLICY}`, "library"],
    ]);
    // The sync looked for the shared tables again, and read each one; not the trashed one.
    expect(searches()).toHaveLength(2);
    expect(queries.some((query) => query.table === UNSHARED_TABLE)).toBe(false);
    expect(new Set(queries.map((query) => query.table)).size).toBe(6);

    // Without a database named, nothing more is needed; without finding them, a database is.
    const listless = await request("PATCH", `/api/v1/admin/sources/${created.body.id}`, {
      userId: admin.id,
      body: { config: { allShared: true, apiUrl: notion.url } },
    });
    expect(listless.status).toBe(200);
    expect(listless.body.config).toMatchObject({
      allShared: true,
      sharedAuthority: "knowledge",
      databases: [],
    });
    const none = await request("PATCH", `/api/v1/admin/sources/${created.body.id}`, {
      userId: admin.id,
      body: { config: { allShared: false, apiUrl: notion.url } },
    });
    expect(none.body.error.fields).toEqual({ "config.databases": "Add a database" });
  });

  it("searches the shared databases edited last when more are shared, and says so", async () => {
    fillers = 25;
    wikiArchive = true;
    const source = await connectShared();
    const admin = await createUser({ isAdmin: true });
    const check = await request("POST", `/api/v1/admin/sources/${source.id}/check`, { userId: admin.id });
    expect(check.body.ok).toBe(true);
    expect(check.body.message).toBe(
      "Reached Notion; searching Meeting notes, Wiki, Salaries, Projects, Partners, Events, Filler 1, Filler 2 and 13 more. More than 20 databases are shared with the integration: Connector searches the 20 edited last",
    );
    // Notion answered ten tables at a time: Connector read every part, and kept Wiki's
    // archive, found after the 21st database (the 13th name above).
    expect(searches().map((req) => (JSON.parse(req.body) as { start_cursor?: string }).start_cursor)).toEqual(
      [undefined, "10", "20", "30"],
    );
    await sync();
    expect((await health()).source.status).toEqual({
      at: expect.any(String),
      ok: true,
      message:
        "Read 4 pages of Meeting notes, Wiki, Salaries, Projects, Partners, Events, Filler 1, Filler 2 and 13 more. More than 20 databases are shared with the integration: Connector reads the 20 edited last",
    });
    // Notion's search leaves out Wiki's archive, though it is still shared: it stays.
    wikiArchive = false;
    await sync();
    expect(await storedTables()).toContain(WIKI_ARCHIVE);
  });

  it("reads pages of shared databases with their database, and none of other databases", async () => {
    await connectShared({ authority: "record" });
    await sync();
    const rita = await createUser();
    const policy = await request("GET", itemPath(`notion:page:${POLICY}`), { userId: rita.id });
    expect(policy.status).toBe(200);
    expect(policy.body).toMatchObject({
      authority: "record",
      metadata: { database: "Wiki" },
      related: [{ id: `notion:database:${TABLE[WIKI]}`, title: "Wiki", relation: "database" }],
    });
    // The integration reads the page, but its database is not shared (it was found nowhere).
    expect((await request("GET", itemPath(`notion:page:${HIDDEN}`), { userId: rita.id })).status).toBe(404);
  });

  it("finds databases by name and reads them with their fields and the pages edited last", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    const rita = await createUser();
    const found = await request("GET", "/api/v1/search?q=meeting%20notes", { userId: rita.id });
    // The database first (its name has both words), then its page with them.
    expect(found.body.results.map((result: { id: string }) => result.id)).toEqual([
      `notion:database:${TABLE[MEETINGS]}`,
      `notion:page:${MEETING}`,
    ]);
    expect(found.body.results[0]).toEqual({
      id: `notion:database:${TABLE[MEETINGS]}`,
      title: "Meeting notes",
      url: `https://www.notion.so/${MEETINGS.replaceAll("-", "")}`,
      snippet: "Database with the fields Title, Notes, Date",
      type: "database",
      source: { slug: "notion", name: "Notion", kind: "notion" },
      authority: "history",
      date: expect.any(String),
      status: null,
    });

    const item = await request("GET", itemPath(`notion:database:${TABLE[MEETINGS]}`), { userId: rita.id });
    expect(item.status).toBe(200);
    expect(item.body).toMatchObject({
      id: `notion:database:${TABLE[MEETINGS]}`,
      type: "database",
      title: "Meeting notes",
      authority: "history",
      metadata: { fields: ["Title", "Notes", "Date"] },
      related: [{ id: `notion:page:${MEETING}`, title: "Team meeting", relation: "page" }],
    });
    // The table changed after its pages: the item is never older than its search result.
    expect(Date.parse(item.body.date)).toBeGreaterThanOrEqual(Date.parse(found.body.results[0].date));
    expect(item.body.text).toBe(
      [
        "# Meeting notes",
        "",
        "A Notion database: each row is a page. Fields:",
        "",
        "- **Title** (title)",
        "- **Notes** (rich_text)",
        "- **Date** (date)",
        "",
        "## Edited last",
        "",
        "| Title | Date |",
        "| --- | --- |",
        `| [Team meeting](https://www.notion.so/${MEETING.replaceAll("-", "")}) | 2026-11-20 |`,
      ].join("\n"),
    );
    // The database's own ID reads its one table; tables of other databases are not found.
    expect((await request("GET", itemPath(`notion:database:${MEETINGS}`), { userId: rita.id })).body.id).toBe(
      `notion:database:${TABLE[MEETINGS]}`,
    );
    expect(
      (await request("GET", itemPath(`notion:database:${TABLE[OTHER]}`), { userId: rita.id })).status,
    ).toBe(404);
  });

  it("lists a database's rows, filtered by its fields and sorted, a part at a time", async () => {
    await connect([{ id: WIKI }]);
    const rita = await createUser();
    const token = await createToken(rita.id, "Claude");
    const wiki = `notion:database:${TABLE[WIKI]}`;
    const response = await request("POST", `${itemPath(wiki)}/rows`, {
      token,
      body: {
        filters: [
          { field: "status", op: "equals", value: "published" },
          { field: "Owner", op: "contains", value: "rita" },
        ],
        sorts: [{ field: "Name" }],
        limit: 10,
      },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      database: {
        id: wiki,
        title: "Wiki",
        url: `https://www.notion.so/${WIKI.replaceAll("-", "")}`,
        source: { slug: "notion", name: "Notion", kind: "notion" },
        authority: "knowledge",
      },
      fields: [
        { name: "Name", type: "title", options: [] },
        { name: "Summary", type: "rich_text", options: [] },
        { name: "Status", type: "status", options: ["Published", "Draft"] },
        { name: "Owner", type: "people", options: [] },
        { name: "Related", type: "relation", options: [] },
      ],
      rows: [
        {
          id: `notion:page:${POLICY}`,
          title: "Travel policy",
          url: `https://www.notion.so/${POLICY.replaceAll("-", "")}`,
          date: expect.any(String),
          status: "Published",
          fields: {
            Summary: "How we book trains and hotels for work trips.",
            Status: "Published",
            Owner: "Rita Reader",
          },
        },
      ],
      next: null,
    });
    // Options take Notion's spelling; a name means the people called so (Ravi is not Rita).
    expect(queries[0]!.body).toEqual({
      filter: {
        and: [
          { property: "sts", status: { equals: "Published" } },
          { property: "own", people: { contains: "u1" } },
        ],
      },
      sorts: [{ property: "Name", direction: "ascending" }],
      page_size: 10,
    });
    const [logged] = await getDb().select().from(activity).orderBy(desc(activity.createdAt)).limit(1);
    expect(logged).toMatchObject({
      action: "rows",
      query: `${wiki}: status equals "published" and Owner contains "rita"`,
      results: 1,
      sources: [{ slug: "notion", ok: true, count: 1 }],
    });

    // A part at a time: the next part starts where the first ended.
    const first = await request("POST", `${itemPath(wiki)}/rows`, {
      userId: rita.id,
      body: { filters: [{ field: "Status", op: "is_not_empty" }], limit: 1 },
    });
    expect(first.body.rows.map((row: { id: string }) => row.id)).toEqual([`notion:page:${POLICY}`]);
    expect(first.body.next).toBe("1");
    const second = await request("POST", `${itemPath(wiki)}/rows`, {
      userId: rita.id,
      body: { filters: [{ field: "Status", op: "is_not_empty" }], limit: 1, cursor: first.body.next },
    });
    expect(second.body.rows.map((row: { id: string }) => row.id)).toEqual([`notion:page:${OLD_POLICY}`]);
    expect(second.body.next).toBeNull();
    expect(queries.at(-1)!.body).toEqual({
      filter: { property: "sts", status: { is_not_empty: true } },
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
      page_size: 1,
      start_cursor: "1",
    });
  });

  it("answers a query that does not fit the database as the caller's mistake, not the source's", async () => {
    await connect([{ id: WIKI }]);
    const rita = await createUser();
    const token = await createToken(rita.id, "Claude");
    const ask = (filters: unknown[]) =>
      request("POST", `${itemPath(`notion:database:${TABLE[WIKI]}`)}/rows`, { token, body: { filters } });
    const refused = async (filters: unknown[], message: string) => {
      const response = await ask(filters);
      expect(response.status, message).toBe(422);
      expect(response.body.error).toEqual({ code: "invalid_query", message });
    };
    await refused(
      [{ field: "Stage", op: "equals", value: "Done" }],
      "Wiki has no field “Stage”; its fields are Name, Summary, Status, Owner, Related, and created_time and last_edited_time",
    );
    await refused(
      [{ field: "Status", op: "equals", value: "Archived" }],
      "Status has no option “Archived”; its options are Published, Draft",
    );
    await refused(
      [{ field: "Status", op: "greater_than", value: "Draft" }],
      "Status (status) takes equals, not_equals, is_empty, is_not_empty",
    );
    await refused(
      [{ field: "created_time", op: "after", value: "last week" }],
      "created_time takes a date, e.g. 2026-11-30",
    );
    await refused(
      [{ field: "created_time", op: "after", value: "2026-02-31" }],
      "created_time takes a date, e.g. 2026-11-30",
    );
    await refused([{ field: "Summary", op: "contains" }], "Give a value to compare Summary with");
    // People's names come from Notion, if it gives them to the integration (kept for a while when it does).
    peopleRefused = true;
    await refused(
      [{ field: "Owner", op: "contains", value: "Rita" }],
      "Notion does not tell the integration people's names: an admin adds the capability Read user information to it",
    );
    peopleRefused = false;
    await refused([{ field: "Owner", op: "contains", value: "Nobody" }], "Notion has no one named “Nobody”");
    await refused(
      [{ field: "Owner", op: "not_contains", value: "Smith" }],
      "More than 10 people match “Smith”: use a full name or a Notion user ID",
    );
    // What only Notion finds invalid is the caller's mistake too.
    const cursor = await request("POST", `${itemPath(`notion:database:${TABLE[WIKI]}`)}/rows`, {
      token,
      body: { cursor: "made-up" },
    });
    expect(cursor.status).toBe(422);
    expect(cursor.body.error).toEqual({
      code: "invalid_query",
      message: "Notion answered HTTP 400: start_cursor is not valid.",
    });
    // Notion gave no pages, and the source answered each time.
    expect(queries).toHaveLength(0);
    const logged = await getDb().select().from(activity);
    expect(logged).toHaveLength(10);
    expect(logged.every((entry) => entry.sources.every((source) => source.ok))).toBe(true);
    const sources = await request("GET", "/api/v1/sources", { userId: rita.id });
    expect(sources.body.items[0].state).not.toBe("failing");
  });

  it("has rows only for databases of the source that the caller may use", async () => {
    await connect([{ id: WIKI }], { accessGroups: ["/staff"] });
    const member = await createUser({ signInGroups: ["/staff"] });
    const outsider = await createUser();
    const rows = (id: string, userId: string) =>
      request("POST", `${itemPath(id)}/rows`, { userId, body: {} });
    expect((await rows(`notion:database:${TABLE[WIKI]}`, member.id)).status).toBe(200);
    expect((await rows(`notion:page:${POLICY}`, member.id)).status).toBe(404);
    expect((await rows(`notion:database:${UNSHARED_TABLE}`, member.id)).status).toBe(404);
    expect((await rows(`crm:database:${TABLE[WIKI]}`, member.id)).status).toBe(404);
    expect((await rows("not-an-id", member.id)).status).toBe(404);
    const before = notion.requests.length;
    expect((await rows(`notion:database:${TABLE[WIKI]}`, outsider.id)).status).toBe(404);
    expect(notion.requests).toHaveLength(before);
    const bad = await request("POST", `${itemPath(`notion:database:${TABLE[WIKI]}`)}/rows`, {
      userId: member.id,
      body: { filters: [{ field: "Status", op: "like" }], limit: 500 },
    });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.fields)).toEqual(["filters.0.op", "limit"]);
  });

  it("stops showing a database Notion no longer shares: its rows at once, its pages after the next sync", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    await sync();
    const rita = await createUser();
    expect(await found(rita.id, "meeting notes")).toEqual([
      `notion:database:${TABLE[MEETINGS]}`,
      `notion:page:${MEETING}`,
    ]);
    revoked.add(TABLE[MEETINGS]!);
    const rows = (body: unknown) =>
      request("POST", `${itemPath(`notion:database:${TABLE[MEETINGS]}`)}/rows`, { userId: rita.id, body });
    expect((await rows({})).status).toBe(404);
    // Connector asks Notion before it names the fields it read minutes ago.
    expect((await rows({ filters: [{ field: "Stage", op: "is_empty" }] })).status).toBe(404);
    // Asking for rows did not fail the source.
    expect((await health()).source.state).toBe("ok");
    await sync();
    expect(await found(rita.id, "meeting notes")).toEqual([]);
    expect(await found(rita.id, "travel policy")).toContain(`notion:page:${POLICY}`);
    // A table moved to a database the source does not have is no longer the source's.
    moved.set(TABLE[WIKI]!, OTHER);
    const wiki = await request("POST", `${itemPath(`notion:database:${TABLE[WIKI]}`)}/rows`, {
      userId: rita.id,
      body: { filters: [{ field: "Stage", op: "is_empty" }] },
    });
    expect(wiki.status).toBe(404);
  });

  it("gives agents a database's rows with query_database", async () => {
    await connectShared({ authority: "record" });
    const rita = await createUser();
    const token = await createToken(rita.id, "Claude");
    const response = await request("POST", "/mcp", {
      token,
      headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "query_database",
          arguments: {
            id: `notion:database:${TABLE[MEETINGS]}`,
            filters: [{ field: "last_edited_time", op: "past_week" }],
            sort: [{ field: "Date", direction: "descending" }],
          },
        },
      },
    });
    expect(response.status).toBe(200);
    const result = response.body.result as { isError?: boolean; structuredContent: Record<string, unknown> };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      database: {
        id: `notion:database:${TABLE[MEETINGS]}`,
        title: "Meeting notes",
        source: "Notion",
        authority: "Records",
      },
      rows: [{ id: `notion:page:${MEETING}`, title: "Team meeting", fields: { Date: "2026-11-20" } }],
      next_cursor: null,
    });
    expect(queries.at(-1)!.body).toEqual({
      filter: { timestamp: "last_edited_time", last_edited_time: { past_week: {} } },
      sorts: [{ property: "Date", direction: "descending" }],
      page_size: 25,
    });
  });
});
