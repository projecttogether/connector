import { describe, expect, it } from "vitest";
import { embeddingText, passagesOf } from "./passages";

const item = (body: string, summary = "") => ({ ref: null, title: "Book a meeting room", summary, body });

describe("passages", () => {
  it("keeps a short item in one passage, with its summary first", () => {
    expect(passagesOf(item("# Rooms\n\nAdd the room as a guest.", "How to book a room."))).toEqual([
      "How to book a room.\n\n# Rooms\n\nAdd the room as a guest.",
    ]);
    // A text that starts with its summary does not repeat it.
    expect(passagesOf(item("How to book a room.\n\nAdd the room.", "How to book a room."))).toEqual([
      "How to book a room.\n\nAdd the room.",
    ]);
  });

  it("cuts a long text between paragraphs, and a long paragraph after a sentence", () => {
    const paragraph = (n: number) => `Paragraph ${n}. ${"Words that fill the paragraph. ".repeat(14).trim()}`;
    const body = Array.from({ length: 6 }, (_, n) => paragraph(n)).join("\n\n");
    const passages = passagesOf(item(body));
    expect(passages.length).toBeGreaterThan(1);
    for (const passage of passages) expect(passage.length).toBeLessThanOrEqual(1_200);
    expect(passages.join("\n\n")).toBe(body);

    const long = "A sentence of the long paragraph. ".repeat(80).trim();
    const pieces = passagesOf(item(long));
    expect(pieces.length).toBeGreaterThan(2);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(1_200);
      expect(piece.endsWith(".")).toBe(true);
    }
  });

  it("has one empty passage for an item without text, embedded as its title", () => {
    expect(passagesOf(item(""))).toEqual([""]);
    expect(embeddingText({ ref: null, title: "Travel" }, "")).toBe("Travel");
    expect(embeddingText({ ref: "LB-12", title: "Travel" }, "By train.")).toBe("LB-12: Travel\n\nBy train.");
    // A very long title: its start, so that title and passage stay well within the model's input.
    const passage = "y".repeat(1_200);
    expect(embeddingText({ ref: null, title: "t".repeat(1_000) }, passage)).toBe(
      `${"t".repeat(200)}\n\n${passage}`,
    );
  });

  it("embeds at most 200 passages of an item", () => {
    const body = Array.from({ length: 400 }, (_, n) => `${"x".repeat(1_000)} ${n}`).join("\n\n");
    expect(passagesOf(item(body))).toHaveLength(200);
  });
});
