import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc } from "drizzle-orm";
import { resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { activity } from "../db/schema";
import { bearerOf, startFakeApp, type FakeApp, type FakeRequest } from "../test/fake-app";
import { createSource, createToken, createUser, request, resetDatabase } from "../test/helpers";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/*
 * A stand-in for Notion's API: two databases shared with the integration
 * (a wiki and meeting notes), a third that is shared but not chosen in
 * Connector, and one that is not shared at all. Queries apply their filters
 * to the pages, as Notion does, and its search finds the shared tables.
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
/** Notion's search answers at most this many results at once. */
const SEARCH_PAGE = 10;
/** The integration may not read the workspace's people. */
let peopleRefused = false;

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
/** How long Notion takes to describe a database or a table. */
let metadataDelayMs = 0;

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
  if (match && TITLES[match[1]!]) {
    const id = match[1]!;
    return {
      delayMs: metadataDelayMs,
      json: {
        object: "database",
        id,
        title: text(TITLES[id]!),
        data_sources: [{ id: TABLE[id], name: TITLES[id] }],
      },
    };
  }
  if (req.path === "/v1/search" && req.method === "POST") {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    return { delayMs: metadataDelayMs, json: part(sharedSources(), body, SEARCH_PAGE) };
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
    const json = dataSourceJson(database);
    const now = moved.get(match[1]!);
    return {
      delayMs: metadataDelayMs,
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
    const results = PAGES.filter(
      (page) =>
        page.database === database && !page.trashed && matches(page, body.filter as Record<string, unknown>),
    ).sort((a, b) => b.edited.localeCompare(a.edited));
    return { json: part(results.map(pageJson), body) };
  }
  match = /^\/v1\/pages\/([0-9a-f-]+)(\/markdown)?$/.exec(req.path);
  const page = match ? PAGES.find((candidate) => candidate.id === match![1]) : undefined;
  if (page && match![2]) {
    return {
      json: {
        object: "page_markdown",
        id: page.id,
        markdown: "## Booking\n\nBook trains at least two weeks ahead.",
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
});
afterAll(() => notion.close());

async function connect(databases: unknown[], options: { secret?: string; accessGroups?: string[] } = {}) {
  return createSource({
    kind: "notion",
    slug: "notion",
    name: "Notion",
    config: { baseUrl: "https://www.notion.so/example-org", databases, apiUrl: notion.url },
    secret: { integrationSecret: options.secret ?? "ntn_secret" },
    accessGroups: options.accessGroups,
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

describe("Notion", () => {
  beforeEach(async () => {
    await resetDatabase();
    queries.length = 0;
    metadataDelayMs = 0;
    fillers = 0;
    wikiArchive = false;
    revoked.clear();
    moved.clear();
    peopleRefused = false;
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

  it("searches every chosen database for all words, each at its level, and only those", async () => {
    await connect([
      { id: WIKI, authority: "knowledge" },
      { id: MEETINGS, authority: "history" },
    ]);
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=the%20travel%20policy", { userId: rita.id });
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      {
        id: `notion:page:${POLICY}`,
        title: "Travel policy",
        url: `https://www.notion.so/${POLICY.replaceAll("-", "")}`,
        snippet: "How we book trains and hotels for work trips.",
        type: "page",
        source: { slug: "notion", name: "Notion", kind: "notion" },
        authority: "knowledge",
        date: expect.any(String),
        status: "Published",
      },
    ]);
    expect(response.body.sources).toEqual([expect.objectContaining({ slug: "notion", ok: true, count: 1 })]);
    // Each word must match the title or a text property; "the" is too common to count.
    expect(queries.find((query) => query.table === TABLE[WIKI])?.body.filter).toEqual({
      and: ["travel", "policy"].map((term) => ({
        or: [
          { property: "title", title: { contains: term } },
          { property: "sum", rich_text: { contains: term } },
        ],
      })),
    });

    const travel = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    const found = travel.body.results.map((result: { id: string; authority: string }) => [
      result.id,
      result.authority,
    ]);
    // Title matches first; the database outside the source, a page whose table moved
    // to another database and the trashed page never appear.
    expect(found).toEqual([
      [`notion:page:${POLICY}`, "knowledge"],
      [`notion:page:${MEETING}`, "history"],
      [`notion:page:${OLD_POLICY}`, "knowledge"],
    ]);
    expect(queries.some((query) => query.table === TABLE[OTHER])).toBe(false);
    const meeting = travel.body.results.find(
      (result: { id: string }) => result.id === `notion:page:${MEETING}`,
    );
    expect(meeting.snippet).toBe("We agreed on the travel budget for the spring.");
  });

  it("reads pages of the chosen databases in full, and no others", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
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
    const markdown = notion.requests.find((req) => req.path === `/v1/pages/${POLICY}/markdown`);
    expect(markdown?.url.searchParams.get("markdown_version")).toBe("v2");

    // A page the integration sees in another database, a trashed page and an unknown one are not found.
    expect((await read(OUTSIDE)).status).toBe(404);
    expect(notion.requests.some((req) => req.path === `/v1/pages/${OUTSIDE}/markdown`)).toBe(false);
    expect((await read(TRASHED)).status).toBe(404);
    expect((await read("cccccccc-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await read("not-an-id")).status).toBe(404);
  });

  it("keeps searching the databases that answer when one fails", async () => {
    await connect([{ id: WIKI }, { id: UNSHARED }]);
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    expect(response.body.results.map((result: { id: string }) => result.id)).toEqual([
      `notion:page:${POLICY}`,
      `notion:page:${OLD_POLICY}`,
    ]);
    expect(response.body.sources).toEqual([expect.objectContaining({ slug: "notion", ok: true })]);
  });

  it("fails as a source when no database answers, without failing the search", async () => {
    await connect([{ id: WIKI }], { secret: "ntn_wrong" });
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([]);
    expect(response.body.sources).toEqual([
      expect.objectContaining({
        slug: "notion",
        ok: false,
        error: "Notion refused the credentials: API token is invalid.",
      }),
    ]);
  });

  it("asks three tables at once and the rest a third of a second apart", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS }, { id: OTHER }, { id: PROJECTS }, { id: PARTNERS }]);
    const rita = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: rita.id });
    expect(response.body.sources).toEqual([expect.objectContaining({ slug: "notion", ok: true })]);
    expect(queries).toHaveLength(5);
    const first = Math.min(...queries.map((query) => query.at));
    const startOf = (database: string) =>
      queries.find((query) => query.table === TABLE[database])!.at - first;
    expect(startOf(PROJECTS)).toBeGreaterThanOrEqual(300);
    expect(startOf(PARTNERS)).toBeGreaterThanOrEqual(650);
  });

  it("answers within a short source time when reading the tables was slow, from all six databases", async () => {
    process.env.SOURCE_TIMEOUT_SECONDS = "1";
    resetConfigForTests();
    // Reading the databases and their tables takes half the time already.
    metadataDelayMs = 250;
    try {
      await connect([WIKI, MEETINGS, OTHER, PROJECTS, PARTNERS, EVENTS].map((id) => ({ id })));
      const rita = await createUser();
      const response = await request("GET", "/api/v1/search?q=policy", { userId: rita.id });
      expect(response.body.sources).toEqual([
        expect.objectContaining({ slug: "notion", ok: true, count: 1 }),
      ]);
      expect(queries).toHaveLength(6);
    } finally {
      delete process.env.SOURCE_TIMEOUT_SECONDS;
      resetConfigForTests();
    }
  });

  it("lists recent changes of the chosen databases, newest first", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    const rita = await createUser();
    const response = await request("GET", "/api/v1/recent?days=7", { userId: rita.id });
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual([`notion:page:${MEETING}`]);
    const filter = queries[0]!.body.filter as {
      timestamp: string;
      last_edited_time: { on_or_after: string };
    };
    expect(filter.timestamp).toBe("last_edited_time");
    expect(Date.now() - Date.parse(filter.last_edited_time.on_or_after)).toBeGreaterThan(6.9 * 86_400_000);
    expect(queries[0]!.body.sorts).toEqual([{ timestamp: "last_edited_time", direction: "descending" }]);
  });

  it("is open only to its access groups", async () => {
    await connect([{ id: WIKI }], { accessGroups: ["/staff"] });
    const outsider = await createUser();
    const response = await request("GET", "/api/v1/search?q=travel", { userId: outsider.id });
    expect(response.body.results).toEqual([]);
    expect(notion.requests).toHaveLength(0);
    expect(
      (
        await request("GET", `/api/v1/items/${encodeURIComponent(`notion:page:${POLICY}`)}`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(404);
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
    // The tables found are kept for a while: the search did not look for them again.
    expect(searches()).toHaveLength(1);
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
  });

  it("reads pages of shared databases with their database, and none of other databases", async () => {
    await connectShared({ authority: "record" });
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
    const rita = await createUser();
    const found = await request("GET", "/api/v1/search?q=meeting%20notes", { userId: rita.id });
    expect(found.body.results).toEqual([
      {
        id: `notion:database:${TABLE[MEETINGS]}`,
        title: "Meeting notes",
        url: `https://www.notion.so/${MEETINGS.replaceAll("-", "")}`,
        snippet: "Database with the fields Title, Notes, Date",
        type: "database",
        source: { slug: "notion", name: "Notion", kind: "notion" },
        authority: "history",
        date: expect.any(String),
        status: null,
      },
    ]);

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

  it("stops showing a database Notion no longer shares, though Connector read it minutes ago", async () => {
    await connect([{ id: WIKI }, { id: MEETINGS, authority: "history" }]);
    const rita = await createUser();
    const databases = async () =>
      (await request("GET", "/api/v1/search?q=meeting%20notes", { userId: rita.id })).body.results
        .filter((result: { type: string }) => result.type === "database")
        .map((result: { id: string }) => result.id);
    expect(await databases()).toEqual([`notion:database:${TABLE[MEETINGS]}`]);
    revoked.add(TABLE[MEETINGS]!);
    expect(await databases()).toEqual([]);
    const rows = (body: unknown) =>
      request("POST", `${itemPath(`notion:database:${TABLE[MEETINGS]}`)}/rows`, { userId: rita.id, body });
    expect((await rows({})).status).toBe(404);
    // Connector asks Notion before it names the fields it read minutes ago.
    expect((await rows({ filters: [{ field: "Stage", op: "is_empty" }] })).status).toBe(404);
    // A table moved to a database the source does not have is no longer the source's.
    moved.set(TABLE[WIKI]!, OTHER);
    const wiki = await request("POST", `${itemPath(`notion:database:${TABLE[WIKI]}`)}/rows`, {
      userId: rita.id,
      body: { filters: [{ field: "Stage", op: "is_empty" }] },
    });
    expect(wiki.status).toBe(404);
    const sources = await request("GET", "/api/v1/sources", { userId: rita.id });
    expect(sources.body.items[0].state).not.toBe("failing");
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
