import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { config, resetConfigForTests } from "../config";
import { getSetting, putSetting } from "../core/settings";
import { getDb } from "../db/client";
import { items, sources, vectorRemovals } from "../db/schema";
import { removeItem, upsertItem } from "../sources/index-store";
import { itkbItem } from "../sources/itkb";
import { startFakeApp, type FakeApp } from "../test/fake-app";
import { TEST_QDRANT_URL } from "../test/env";
import { createAdminToken, createSource, createUser, request, resetDatabase } from "../test/helpers";
import { collectionExists, collectionName, countPoints } from "./qdrant";
import { syncVectors } from "./sync";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/*
 * Semantic search with a real Qdrant (compose.dev.yaml) and a stand-in for
 * the embedding service: a word's vector is its concept, so "buche" and
 * "book", "meetingraum" and "meeting room" lie close, as with a
 * multilingual model. Other words land, weakly, on dimensions of their own.
 */

const MODEL = "connector-test-concepts";
const OTHER_MODEL = "connector-test-concepts-2";
const STAFF = "/example/tools/knowledge-base";
const OPERATORS = "/example/roles/it-operators";
const SITE = "https://it.example.org";
const CONCEPTS: Record<string, number> = {
  meeting: 0,
  room: 0,
  rooms: 0,
  meetingraum: 0,
  besprechungsraum: 0,
  book: 1,
  booking: 1,
  buche: 1,
  buchen: 1,
  reserve: 1,
  zoom: 2,
  video: 2,
  security: 3,
  vpn: 4,
  tunnel: 4,
};
const DIMENSIONS = 32;

function vectorOf(text: string): number[] {
  const vector = Array.from({ length: DIMENSIONS }, () => 0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const concept = CONCEPTS[word];
    if (concept !== undefined) vector[concept]! += 1;
    else vector[8 + ([...word].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 24)]! += 0.2;
  }
  return vector;
}

let embeddings: FakeApp;
let embeddingsDown = false;
let embeddingsDelayMs = 0;
const embedded = () =>
  embeddings.requests.flatMap((req) => (JSON.parse(req.body) as { input: string[] }).input).length;

const run = () => syncVectors(getDb(), new AbortController().signal);
const semantic = () => config().semantic!;
const never = new AbortController().signal;
const pointsOf = (itemId: string, model = MODEL) =>
  countPoints(
    semantic(),
    collectionName(model),
    { must: [{ key: "item_id", match: { value: itemId } }] },
    never,
  );

async function dropCollections() {
  for (const model of [MODEL, OTHER_MODEL]) {
    await fetch(`${TEST_QDRANT_URL}/collections/${collectionName(model)}`, { method: "DELETE" });
  }
}

function useSemantic(model = MODEL) {
  process.env.QDRANT_URL = TEST_QDRANT_URL;
  process.env.EMBEDDINGS_URL = `${embeddings.url}/v1`;
  process.env.EMBEDDINGS_MODEL = model;
  resetConfigForTests();
}

type PageInput = { id: string; title: string; text: string; visibility?: string; groups?: string[] };

async function store(sourceId: string, page: PageInput) {
  const visibility = page.visibility ?? "staff";
  const item = itkbItem(
    {
      id: page.id,
      title: page.title,
      description: null,
      search_terms: [],
      page_type: "guideline",
      status: "active",
      visibility,
      allowed_groups: page.groups ?? (visibility === "public" ? [] : [STAFF]),
      last_updated: "2026-11-02",
      source_path: `docs/${page.id}.md`,
      rendered_url: `${SITE}/${page.id}`,
      agent: null,
    },
    page.text.split("\n\n").map((text) => ({ text })),
  );
  await upsertItem(getDb(), sourceId, item!);
  const [row] = await getDb()
    .select({ id: items.id })
    .from(items)
    .where(sql`${items.sourceId} = ${sourceId} and ${items.externalId} = ${page.id}`);
  return row!.id;
}

const BOOKING: PageInput = {
  id: "book-meeting-room",
  title: "Book a meeting room",
  text: "Open Google Calendar.\n\nAdd the room as a guest of the event.",
};
const ZOOM: PageInput = {
  id: "zoom-security",
  title: "Zoom security",
  text: Array.from(
    { length: 6 },
    (_, n) =>
      `Part ${n}. Turn on the waiting room before a video call. ${"Keep the link to the call private. ".repeat(25)}`,
  ).join("\n\n"),
};
const SERVER_ROOM: PageInput = {
  id: "server-room",
  title: "Server room",
  text: "Operators book the server room for maintenance.",
  visibility: "it-operator",
  groups: [OPERATORS],
};
const QUESTION = "wie buche ich einen meetingraum";

async function search(query: string, as: { userId?: string; token?: string }) {
  const response = await request("GET", `/api/v1/search?q=${encodeURIComponent(query)}&limit=5`, as);
  expect(response.status).toBe(200);
  return response.body as {
    results: { id: string; snippet: string }[];
    sources: { slug: string; ok: boolean }[];
  };
}
const idsOf = (body: { results: { id: string }[] }) => body.results.map((result) => result.id);

let sourceId: string;

beforeAll(async () => {
  embeddings = await startFakeApp((req) => {
    if (embeddingsDown) return { status: 503, json: { error: "down" } };
    const { input } = JSON.parse(req.body) as { input: string[] };
    return {
      json: { data: input.map((text, index) => ({ index, embedding: vectorOf(text) })) },
      delayMs: embeddingsDelayMs,
    };
  });
});

afterAll(async () => {
  await dropCollections();
  delete process.env.QDRANT_URL;
  delete process.env.EMBEDDINGS_URL;
  delete process.env.EMBEDDINGS_MODEL;
  resetConfigForTests();
  await embeddings.close();
});

beforeEach(async () => {
  await resetDatabase();
  await dropCollections();
  embeddingsDown = false;
  embeddingsDelayMs = 0;
  embeddings.requests.length = 0;
  useSemantic();
  const source = await createSource({
    kind: "itkb",
    config: { baseUrl: SITE },
    secret: { webhookSecret: "itkb-secret" },
    accessGroups: [STAFF],
    serviceAccess: true,
  });
  sourceId = source.id;
});

describe("semantic search", () => {
  it("finds a page by meaning that full-text search misses, by the passage that matches", async () => {
    await store(sourceId, BOOKING);
    await store(sourceId, ZOOM);
    const staff = await createUser({ signInGroups: [STAFF] });

    // Before the worker embedded the pages: full-text search only, which knows no German words for them.
    expect(idsOf(await search(QUESTION, { userId: staff.id }))).toEqual([]);

    await run();
    const found = await search(QUESTION, { userId: staff.id });
    expect(found.results[0]?.id).toBe("itkb:page:book-meeting-room");
    expect(found.results[0]?.snippet).toBe("Open Google Calendar. Add the room as a guest of the event.");
    // Each page once, however many of its passages are near.
    expect(new Set(idsOf(found)).size).toBe(found.results.length);

    // Full-text results still count, and come first when both ways agree.
    const both = await search("zoom", { userId: staff.id });
    expect(idsOf(both)[0]).toBe("itkb:page:zoom-security");

    // A word left out (or a quoted phrase) asks for exactly that: nothing merely near in meaning.
    expect(idsOf(await search(`${QUESTION} -calendar`, { userId: staff.id }))).toEqual([]);

    // Changed since the worker embedded it: not found by its old meaning until embedded again.
    await store(sourceId, { ...BOOKING, text: "Ask the office team." });
    expect(idsOf(await search(QUESTION, { userId: staff.id }))).not.toContain("itkb:page:book-meeting-room");
  });

  it("gives bots the part of a long page found by meaning, also when its words matched elsewhere", async () => {
    const section = (n: number) => `Section ${n}. ${"Keep the link to the call private. ".repeat(31)}`;
    await store(sourceId, {
      id: "zoom-rooms",
      title: "Zoom rooms",
      text: [
        "Start a Zoom call from the calendar.",
        ...[1, 2, 3, 4].map(section),
        "To book the meeting room, add the room as a guest of the event.",
      ].join("\n\n"),
    });
    await run();
    const bot = await createAdminToken("service", "Support Agent");
    const query = "zoom meetingraum buchen";

    // Full-text search matches "zoom" at the page's start, semantic search the booking at its end.
    const found = await search(query, { token: bot });
    expect(idsOf(found)).toEqual(["itkb:page:zoom-rooms"]);
    expect(found.results[0]?.snippet).not.toContain("book the meeting room");
    const response = await request("POST", "/api/v1/knowledge/search", { token: bot, body: { query } });
    expect(response.status).toBe(200);
    const [result] = response.body.results as { url: string; text: string }[];
    expect(result?.url).toBe(`${SITE}/zoom-rooms`);
    expect(result?.text.length).toBeLessThanOrEqual(4000);
    expect(result?.text).toContain("Start a Zoom call");
    expect(result?.text).toContain("To book the meeting room, add the room as a guest of the event.");
  });

  it("shows nobody a page they may not see", async () => {
    await store(sourceId, BOOKING);
    await store(sourceId, SERVER_ROOM);
    await run();
    const staff = await createUser({ signInGroups: [STAFF] });
    const operator = await createUser({ signInGroups: [STAFF, OPERATORS] });
    const bot = await createAdminToken("service", "Support Agent");

    expect(idsOf(await search(QUESTION, { userId: staff.id }))).toEqual(["itkb:page:book-meeting-room"]);
    expect(idsOf(await search(QUESTION, { userId: operator.id }))).toContain("itkb:page:server-room");
    expect(idsOf(await search(QUESTION, { token: bot }))).toEqual(["itkb:page:book-meeting-room"]);
  });

  it("keeps Qdrant in step: changed, unchanged and removed items, and removed sources", async () => {
    const zoom = await store(sourceId, ZOOM);
    const booking = await store(sourceId, BOOKING);
    await run();
    const long = await pointsOf(zoom);
    expect(long).toBeGreaterThan(2);
    expect(await pointsOf(booking)).toBe(1);

    // Sent again unchanged: nothing is embedded again.
    const before = embedded();
    await store(sourceId, BOOKING);
    await run();
    expect(embedded()).toBe(before);
    const [done] = await getDb()
      .select({ done: sql<boolean>`${items.vectorsUpdatedAt} = ${items.updatedAt}` })
      .from(items)
      .where(eq(items.id, booking));
    expect(done?.done).toBe(true);

    // Shorter now: the passages it lost are gone.
    await store(sourceId, { ...ZOOM, text: "Turn on the waiting room." });
    await run();
    expect(await pointsOf(zoom)).toBe(1);

    // Removed: noted in the same transaction, then removed from Qdrant.
    await removeItem(getDb(), sourceId, BOOKING.id);
    expect(await getDb().select().from(vectorRemovals)).toHaveLength(1);
    await run();
    expect(await pointsOf(booking)).toBe(0);
    expect(await getDb().select().from(vectorRemovals)).toHaveLength(0);

    // A removed source takes its items' vectors along.
    await getDb().delete(sources).where(eq(sources.id, sourceId));
    await run();
    expect(await pointsOf(zoom)).toBe(0);
  });

  it("searches by words alone while the embedding service or Qdrant is down", async () => {
    await store(sourceId, ZOOM);
    const staff = await createUser({ signInGroups: [STAFF] });

    embeddingsDown = true;
    await run();
    const [due] = await getDb()
      .select({ done: sql<boolean>`${items.vectorsUpdatedAt} is not distinct from ${items.updatedAt}` })
      .from(items);
    expect(due?.done).toBe(false);
    const found = await search("zoom", { userId: staff.id });
    expect(idsOf(found)).toEqual(["itkb:page:zoom-security"]);
    expect(found.sources).toEqual([expect.objectContaining({ slug: "itkb", ok: true })]);

    embeddingsDown = false;
    await run();
    const [after] = await getDb()
      .select({ done: sql<boolean>`${items.vectorsUpdatedAt} = ${items.updatedAt}` })
      .from(items);
    expect(after?.done).toBe(true);

    process.env.QDRANT_URL = "http://127.0.0.1:9";
    resetConfigForTests();
    const withoutQdrant = await search("zoom", { userId: staff.id });
    expect(idsOf(withoutQdrant)).toEqual(["itkb:page:zoom-security"]);
    expect(withoutQdrant.sources).toEqual([expect.objectContaining({ slug: "itkb", ok: true })]);

    // Slow: the embedding service answers after the source's time is up; the words' results still come in time.
    useSemantic();
    process.env.SOURCE_TIMEOUT_SECONDS = "2";
    resetConfigForTests();
    embeddingsDelayMs = 2_500;
    try {
      const slow = await search("zoom", { userId: staff.id });
      expect(idsOf(slow)).toEqual(["itkb:page:zoom-security"]);
      expect(slow.sources).toEqual([expect.objectContaining({ slug: "itkb", ok: true })]);
    } finally {
      delete process.env.SOURCE_TIMEOUT_SECONDS;
      resetConfigForTests();
    }
  });

  it("starts over with a new model or a lost collection, and goes on after a pause", async () => {
    const booking = await store(sourceId, BOOKING);
    await run();
    expect(await getSetting(getDb(), "semantic")).toMatchObject({
      collection: collectionName(MODEL),
      size: 32,
    });

    // A new model: a new collection, the old one removed, every item embedded again.
    useSemantic(OTHER_MODEL);
    await run();
    expect(await collectionExists(semantic(), collectionName(MODEL), never)).toBe(false);
    expect(await pointsOf(booking, OTHER_MODEL)).toBe(1);

    // Qdrant lost the collection: made again, items embedded again.
    await fetch(`${TEST_QDRANT_URL}/collections/${collectionName(OTHER_MODEL)}`, { method: "DELETE" });
    await run();
    expect(await pointsOf(booking, OTHER_MODEL)).toBe(1);

    // Off for a while (a deploy without the settings): the removals wait,
    // and on again it goes on without embedding anything again.
    const zoom = await store(sourceId, ZOOM);
    await run();
    const off = () => {
      delete process.env.QDRANT_URL;
      delete process.env.EMBEDDINGS_URL;
      resetConfigForTests();
    };
    off();
    await removeItem(getDb(), sourceId, BOOKING.id);
    await run();
    expect(await getSetting(getDb(), "semantic")).toMatchObject({ offSince: expect.any(String) });
    expect(await getDb().select().from(vectorRemovals)).toHaveLength(1);
    const before = embedded();
    useSemantic(OTHER_MODEL);
    await run();
    expect(embedded()).toBe(before);
    expect(await pointsOf(booking, OTHER_MODEL)).toBe(0);
    expect(await pointsOf(zoom, OTHER_MODEL)).toBeGreaterThan(0);
    expect(await getSetting(getDb(), "semantic")).not.toHaveProperty("offSince");

    // Off for longer than 30 days: the collection is forgotten, removals need not wait.
    off();
    await run();
    const stored = await getSetting(getDb(), "semantic");
    await putSetting(getDb(), "semantic", { ...stored, offSince: "2026-01-01T00:00:00.000Z" });
    await removeItem(getDb(), sourceId, ZOOM.id);
    await run();
    expect(await getSetting(getDb(), "semantic")).toBeUndefined();
    expect(await getDb().select().from(vectorRemovals)).toHaveLength(0);

    // Never set up: removals do not pile up.
    await store(sourceId, BOOKING);
    await removeItem(getDb(), sourceId, BOOKING.id);
    await run();
    expect(await getDb().select().from(vectorRemovals)).toHaveLength(0);
  });
});
