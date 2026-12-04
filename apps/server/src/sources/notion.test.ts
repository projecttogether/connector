import { describe, expect, it } from "vitest";
import { rowQuerySchema } from "@connector/shared/api/search";
import {
  InvalidQuery,
  databaseText,
  plainMarkdown,
  queryBody,
  snippetOf,
  termsOf,
  textFilter,
  valueText,
  type NotionConfig,
} from "./notion";

const text = (value: string) => [{ plain_text: value }];

describe("Notion search words", () => {
  it("keeps phrases whole, drops common and one-letter words, and keeps at most five", () => {
    expect(termsOf('the "travel policy" for interns, 2026!')).toEqual(["travel policy", "interns", "2026"]);
    expect(termsOf("Budget budget BUDGET")).toEqual(["Budget"]);
    expect(termsOf("a b c d e f g h")).toEqual(["a b c d e f g h"]);
    expect(termsOf("one two three four five six")).toEqual(["one", "two", "three", "four", "five"]);
    expect(termsOf("für die Reise")).toEqual(["Reise"]);
  });

  it("asks for pages whose title or a text property holds each word", () => {
    const table = { title: "title", texts: ["a%3Ab"] };
    expect(textFilter(table, ["travel"])).toEqual({
      or: [
        { property: "title", title: { contains: "travel" } },
        { property: "a%3Ab", rich_text: { contains: "travel" } },
      ],
    });
    expect(textFilter({ title: "title", texts: [] }, ["travel", "policy"])).toEqual({
      and: [
        { or: [{ property: "title", title: { contains: "travel" } }] },
        { or: [{ property: "title", title: { contains: "policy" } }] },
      ],
    });
  });
});

describe("Notion properties as text", () => {
  it("shows each type's value, and nothing for empty values and relations", () => {
    expect(valueText({ type: "title", title: text("Travel policy") })).toBe("Travel policy");
    expect(valueText({ type: "rich_text", rich_text: [] })).toBeNull();
    expect(valueText({ type: "select", select: { name: "Ops" } })).toBe("Ops");
    expect(valueText({ type: "status", status: null })).toBeNull();
    expect(valueText({ type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] })).toBe("a, b");
    expect(
      valueText({ type: "people", people: [{ object: "user", id: "u" }, { name: "Rita Reader" }] }),
    ).toBe("Rita Reader");
    expect(valueText({ type: "date", date: { start: "2026-11-01", end: "2026-11-03" } })).toBe(
      "2026-11-01 – 2026-11-03",
    );
    expect(valueText({ type: "number", number: 0 })).toBe("0");
    expect(valueText({ type: "checkbox", checkbox: false })).toBe("No");
    expect(valueText({ type: "url", url: "https://example.org" })).toBe("https://example.org");
    expect(valueText({ type: "last_edited_time", last_edited_time: "2026-11-02T10:00:00.000Z" })).toBe(
      "2026-11-02",
    );
    expect(valueText({ type: "unique_id", unique_id: { prefix: "OPS", number: 12 } })).toBe("OPS-12");
    expect(valueText({ type: "formula", formula: { type: "boolean", boolean: true } })).toBe("Yes");
    expect(
      valueText({
        type: "rollup",
        rollup: {
          type: "array",
          array: [
            { type: "title", title: text("A") },
            { type: "title", title: text("B") },
          ],
        },
      }),
    ).toBe("A, B");
    expect(valueText({ type: "relation", relation: [{ id: "x" }] })).toBeNull();
    expect(valueText({ type: "button", button: {} })).toBeNull();
  });

  it("cuts snippets around the first match", () => {
    const long = `${"Background. ".repeat(30)}The travel budget is fixed.`;
    const page = {
      object: "page" as const,
      id: "p",
      properties: {
        Name: { type: "title", title: text("Budget") },
        Intro: { type: "rich_text", rich_text: text("Nothing here.") },
        Notes: { type: "rich_text", rich_text: text(long) },
      },
    };
    const snippet = snippetOf(page, ["travel"]);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet).toContain("The travel budget is fixed.");
    expect(snippetOf(page, ["missing"])).toBe("Nothing here.");
    expect(
      snippetOf(
        {
          object: "page",
          id: "p",
          properties: {
            Name: { type: "title", title: text("A") },
            Team: { type: "select", select: { name: "Ops" } },
          },
        },
        [],
      ),
    ).toBe("Team: Ops");
  });
});

describe("Notion's Markdown as plain Markdown", () => {
  it("keeps the text of callouts, toggles, columns and styled tables, and links pages", () => {
    const markdown = [
      '<callout icon="💡" color="yellow_bg">',
      "Book trains early.",
      "",
      'Ask <mention url="user://1" /> or see <mention url="https://www.notion.so/abc">Budget</mention>.',
      "</callout>",
      "<toggle>",
      "Who pays?",
      "",
      'The <b>team</b> pays, from <date start="2026-01-01" end="2026-12-31" />.',
      "</toggle>",
      '<columns><column ratio="50">Left</column><column>Right</column></columns>',
      '<table header-row="true"><tr><td>Rail</td><td>Yes</td></tr></table>',
      '<page url="https://www.notion.so/def">Travel FAQ</page>',
      '<image source="https://example.org/map.png">Map</image>',
      "Literal \\<toggle> and <https://example.org> stay; so does `<b>code</b>`.",
      "```html",
      "<div>kept</div>",
      "```",
    ].join("\n");
    const plain = plainMarkdown(markdown);
    for (const kept of [
      "Book trains early.",
      "Ask  or see [Budget](https://www.notion.so/abc).",
      "Who pays?",
      "The team pays, from 2026-01-01 – 2026-12-31.",
      "Left",
      "Right",
      "Rail",
      "Yes",
      "[Travel FAQ](https://www.notion.so/def)",
      "![Map](https://example.org/map.png)",
      "Literal \\<toggle> and <https://example.org> stay; so does `<b>code</b>`.",
      "<div>kept</div>",
    ]) {
      expect(plain).toContain(kept);
    }
    expect(plain).not.toMatch(
      /(?<!\\)<\/?(callout|toggle|columns|column|table|tr|td|date|page|image|mention)\b/,
    );
  });
});

describe("Notion rows", () => {
  const table = {
    name: "Projects",
    fields: [
      { id: "title", name: "Name", type: "title", options: [] },
      { id: "tag", name: "Tags", type: "multi_select", options: ["Ops", "IT"] },
      { id: "own", name: "Owner", type: "people", options: [] },
      { id: "due", name: "Due", type: "date", options: [] },
      { id: "key", name: "Key", type: "unique_id", options: [] },
      { id: "don", name: "Done", type: "checkbox", options: [] },
      { id: "par", name: "Parent", type: "relation", options: [] },
      { id: "fml", name: "Score", type: "formula", options: [] },
      { id: "rol", name: "Total", type: "rollup", options: [] },
    ],
  };
  const people = async (name: string) => (name === "Rita" ? ["u1"] : ["u1", "u2"]);
  const body = (query: unknown) => queryBody(table, rowQuerySchema.parse(query), people);
  const filterOf = async (filter: unknown) => (await body({ filters: [filter] })).filter;

  it("turns each kind of field's filter into Notion's", async () => {
    expect(await filterOf({ field: "tags", op: "equals", value: "ops" })).toEqual({
      property: "tag",
      multi_select: { contains: "Ops" },
    });
    expect(await filterOf({ field: "Due", op: "greater_than_or_equal", value: "2026-11-01" })).toEqual({
      property: "due",
      date: { on_or_after: "2026-11-01" },
    });
    expect(await filterOf({ field: "Due", op: "next_month" })).toEqual({
      property: "due",
      date: { next_month: {} },
    });
    expect(await filterOf({ field: "Key", op: "equals", value: "OPS-12" })).toEqual({
      property: "key",
      unique_id: { equals: 12 },
    });
    expect(await filterOf({ field: "Done", op: "not_equals", value: "yes" })).toEqual({
      property: "don",
      checkbox: { does_not_equal: true },
    });
    expect(
      await filterOf({
        field: "Parent",
        op: "contains",
        value: "notion:page:1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6",
      }),
    ).toEqual({ property: "par", relation: { contains: "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6" } });
    expect(await filterOf({ field: "Owner", op: "is_empty" })).toEqual({
      property: "own",
      people: { is_empty: true },
    });
    expect(await filterOf({ field: "created_time", op: "before", value: "2026-01-01" })).toEqual({
      timestamp: "created_time",
      created_time: { before: "2026-01-01" },
    });
  });

  it("reads a formula's result from the filter", async () => {
    expect(await filterOf({ field: "Score", op: "greater_than", value: 3 })).toEqual({
      property: "fml",
      formula: { number: { greater_than: 3 } },
    });
    expect(await filterOf({ field: "Score", op: "equals", value: true })).toEqual({
      property: "fml",
      formula: { checkbox: { equals: true } },
    });
    expect(await filterOf({ field: "Score", op: "after", value: "2026-11-01" })).toEqual({
      property: "fml",
      formula: { date: { after: "2026-11-01" } },
    });
    expect(await filterOf({ field: "Score", op: "contains", value: "high" })).toEqual({
      property: "fml",
      formula: { string: { contains: "high" } },
    });
  });

  it("asks for any of the people a name fits, or none of them, within Notion's two levels", async () => {
    expect(
      await body({
        filters: [
          { field: "Owner", op: "contains", value: "Reader" },
          { field: "Owner", op: "not_contains", value: "Rita" },
        ],
        match: "any",
        sorts: [{ field: "Due", direction: "descending" }, { field: "last_edited_time" }],
      }),
    ).toEqual({
      filter: {
        or: [
          {
            or: [
              { property: "own", people: { contains: "u1" } },
              { property: "own", people: { contains: "u2" } },
            ],
          },
          { property: "own", people: { does_not_contain: "u1" } },
        ],
      },
      sorts: [
        { property: "Due", direction: "descending" },
        { timestamp: "last_edited_time", direction: "ascending" },
      ],
      page_size: 25,
    });
  });

  it("refuses what the table cannot answer", async () => {
    await expect(filterOf({ field: "Total", op: "equals", value: 1 })).rejects.toThrow(
      new InvalidQuery("Connector cannot filter by Total (rollup)"),
    );
    await expect(filterOf({ field: "Key", op: "equals", value: "none" })).rejects.toThrow(
      "Key takes a number",
    );
    await expect(filterOf({ field: "Done", op: "equals", value: "maybe" })).rejects.toThrow(
      "Done takes true or false",
    );
    await expect(filterOf({ field: "Parent", op: "contains", value: "the budget" })).rejects.toThrow(
      "Parent takes a page's ID, e.g. notion:page:…",
    );
    await expect(body({ sorts: [{ field: "Stage" }] })).rejects.toThrow("Projects has no field “Stage”");
  });

  it("writes a table's pages as a Markdown table, safe from the pipes in their values", () => {
    const config = { baseUrl: "https://www.notion.so" } as NotionConfig;
    const text = databaseText(
      table,
      [
        {
          object: "page",
          id: "p1",
          url: "https://www.notion.so/p1",
          properties: {
            Name: { type: "title", title: [{ plain_text: "A | B" }] },
            Tags: { type: "multi_select", multi_select: [{ name: "Ops" }] },
            Done: { type: "checkbox", checkbox: true },
          },
        },
      ],
      config,
    );
    expect(text).toContain("- **Tags** (multi_select): Ops, IT");
    expect(text).toContain("| Name | Tags | Owner | Due | Key |");
    expect(text).toContain("| [A \\| B](https://www.notion.so/p1) | Ops |  |  |  |");
  });
});
