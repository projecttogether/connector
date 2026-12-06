import { describe, expect, it } from "vitest";
import { collectionName, pointId } from "./qdrant";
import { fuse } from "./search";

const ids = (list: { id: string }[]) => list.map((entry) => entry.id);
const of = (...keys: string[]) => keys.map((id) => ({ id }));

describe("fuse", () => {
  const key = (entry: { id: string }) => entry.id;
  const none = () => false;

  it("keeps the full-text order when there are no semantic results", () => {
    const precise = (entry: { id: string }) => entry.id === "c";
    expect(ids(fuse(of("a", "b", "c"), [], key, precise, 10))).toEqual(["a", "b", "c"]);
    expect(ids(fuse(of("a", "b", "c"), [], key, precise, 2))).toEqual(["a", "b"]);
  });

  it("puts items found both ways first, and each item once; full-text wins a tie", () => {
    expect(ids(fuse(of("a", "b", "c"), of("c", "d"), key, none, 10))).toEqual(["c", "a", "b", "d"]);
  });

  it("keeps precise full-text results (a reference, every word) on top in their order, and cuts at the limit", () => {
    const precise = (entry: { id: string }) => entry.id === "LB-3" || entry.id === "a";
    expect(ids(fuse(of("LB-3", "a", "b"), of("b", "d", "a"), key, precise, 10))).toEqual([
      "LB-3",
      "a",
      "b",
      "d",
    ]);
    expect(ids(fuse(of("LB-3", "a", "b"), of("b", "d", "a"), key, precise, 2))).toEqual(["LB-3", "a"]);
    // A semantic result is never precise, even when the predicate would say so.
    expect(ids(fuse(of("b"), of("a"), key, precise, 10))).toEqual(["b", "a"]);
  });
});

describe("Qdrant names", () => {
  it("gives each model its own collection", () => {
    expect(collectionName("BAAI/bge-m3")).toMatch(/^connector_baai_bge_m3_[0-9a-f]{8}$/);
    expect(collectionName("BAAI/bge-m3")).not.toBe(collectionName("baai/bge-m3"));
  });

  it("gives a passage the same point ID every time", () => {
    const id = pointId("0b6f3c1e-2d4a-4c55-9b0e-3f1a2b3c4d5e", 2);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(pointId("0b6f3c1e-2d4a-4c55-9b0e-3f1a2b3c4d5e", 2)).toBe(id);
    expect(pointId("0b6f3c1e-2d4a-4c55-9b0e-3f1a2b3c4d5e", 3)).not.toBe(id);
  });
});
