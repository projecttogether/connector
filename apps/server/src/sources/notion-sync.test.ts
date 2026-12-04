import { describe, expect, it } from "vitest";
import type { NotionConfig, Page, Table } from "./notion";
import { needsRead, notionPageItem, syncMessage, type SyncResult } from "./notion-sync";
import { wordsOf } from "./index-store";

const TABLE: Table = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  databaseId: "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6",
  name: "Wiki",
  authority: "knowledge",
  url: null,
  edited: "2026-11-01T10:00:00.000Z",
  fields: [],
};
const EDITED = "2026-11-20T09:15:00.000Z";
const text = (value: string) => [{ plain_text: value }];

const page = (properties: Page["properties"] = {}): Page => ({
  object: "page",
  id: "bbbbbbbb-0000-4000-8000-000000000001",
  url: "https://www.notion.so/bbbbbbbb000040008000000000000001",
  last_edited_time: EDITED,
  properties,
});

const stored = (
  changes: { changedAt?: string; storedAt?: string; metadata?: Record<string, unknown> } = {},
) => ({
  externalId: "bbbbbbbb-0000-4000-8000-000000000001",
  type: "page",
  changedAt: new Date(changes.changedAt ?? EDITED),
  storedAt: new Date(changes.storedAt ?? "2026-11-20T10:00:00.000Z"),
  metadata: changes.metadata ?? { database: "Wiki", databaseId: TABLE.databaseId, tableId: TABLE.id },
});

describe("Notion's sync", () => {
  it("reads a page again only when it is new, edited, moved or read too soon after its edit", () => {
    expect(needsRead(undefined, page(), TABLE)).toBe(true);
    expect(needsRead(stored(), page(), TABLE)).toBe(false);
    expect(needsRead(stored({ changedAt: "2026-11-19T09:15:00.000Z" }), page(), TABLE)).toBe(true);
    expect(needsRead(stored(), page(), { ...TABLE, name: "Handbook" })).toBe(true);
    expect(needsRead(stored(), page(), { ...TABLE, id: "aaaaaaaa-0000-4000-8000-00000000000b" })).toBe(true);
    // Notion gives edit times to the minute: listed a minute after the edit, it may have changed since.
    expect(needsRead(stored({ storedAt: "2026-11-20T09:16:00.000Z" }), page(), TABLE)).toBe(true);
    const metadata = { database: "Wiki", databaseId: TABLE.databaseId, tableId: TABLE.id };
    const listedAt = (at: string) => ({ ...metadata, listedAt: Date.parse(at) });
    expect(needsRead(stored({ metadata: listedAt("2026-11-20T09:16:00.000Z") }), page(), TABLE)).toBe(true);
    expect(needsRead(stored({ metadata: listedAt("2026-11-20T09:20:00.000Z") }), page(), TABLE)).toBe(false);
    // Its content was missing.
    expect(needsRead(stored({ metadata: { ...metadata, unread: true } }), page(), TABLE)).toBe(true);
  });

  it("keeps a page's title, text properties as its summary, content and database", () => {
    const item = notionPageItem(
      page({
        Name: { type: "title", title: text("Travel policy") },
        Summary: { type: "rich_text", rich_text: text("How we book trains.") },
        Notes: { type: "rich_text", rich_text: text("Ask the office first.") },
        Status: { type: "status", status: { name: "Published" } },
      }),
      TABLE,
      { baseUrl: "https://www.notion.so/example-org" } as NotionConfig,
      { markdown: "## Booking\n\nBook trains early." },
    );
    expect(item).toMatchObject({
      externalId: "bbbbbbbb-0000-4000-8000-000000000001",
      type: "page",
      title: "Travel policy",
      summary: "How we book trains. · Ask the office first.",
      status: "Published",
      metadata: { database: "Wiki", databaseId: TABLE.databaseId, tableId: TABLE.id },
      visibility: "all",
      changedAt: new Date(EDITED),
    });
    expect(item.body).toContain("Book trains early.");
  });

  it("says what it read, and how far it got", () => {
    const result: SyncResult = {
      complete: true,
      stopped: false,
      pages: 1234,
      read: 10,
      unread: 0,
      left: 0,
      removed: 0,
      names: ["Wiki", "Meeting notes"],
      more: false,
      capped: false,
      failure: null,
    };
    expect(syncMessage(result)).toBe("Read 1,234 pages of Wiki, Meeting notes");
    expect(syncMessage({ ...result, pages: 1 })).toBe("Read 1 page of Wiki, Meeting notes");
    expect(syncMessage({ ...result, complete: false, left: 234 })).toBe(
      "Reading Notion: 1,000 of 1,234 pages so far",
    );
    expect(syncMessage({ ...result, capped: true, unread: 2 })).toBe(
      "Read 1,234 pages of Wiki, Meeting notes. There are more pages: Connector keeps the 10,000 edited last. Notion did not give the content of 2 pages: Connector reads them again next time",
    );
  });
});

describe("Words of a search", () => {
  it("counts each word once, without signs around it and without left-out words", () => {
    expect(wordsOf("Wie sollen Rechnungen eingereicht werden?")).toEqual([
      "Wie",
      "sollen",
      "Rechnungen",
      "eingereicht",
      "werden",
    ]);
    expect(wordsOf("(VPN) vpn -wifi «Büro» ...")).toEqual(["VPN", "Büro"]);
  });
});
