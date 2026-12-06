import { wordsOf } from "../sources/index-store";

const GAP = "\n\n…\n\n";

/** Shortest piece of a snippet worth looking for: shorter ones occur anywhere. */
const MIN_PIECE = 30;
/** How much of a piece's start and end is looked for when the whole piece is not found. */
const PROBE = 60;

/** A part of the text: `text.slice(start, end)`. The blocks of a text follow each other without gaps. */
type Block = { start: number; end: number };

/** Words of at least three letters, lower case: short ones match almost every text. */
function wordsFor(query: string): string[] {
  return wordsOf(query)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 3);
}

/**
 * Text for comparing (lower case, no heading marks, one space for any
 * whitespace), with the position in `text` of each of its characters.
 */
function normalize(text: string): { value: string; at: number[] } {
  let value = "";
  const at: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    // Heading marks, also where a snippet has the heading's line break as a space.
    if (text[index] === "#" && (index === 0 || /\s/.test(text[index - 1]!))) {
      const mark = /^#{1,6}(?=\s)/.exec(text.slice(index, index + 7));
      if (mark) {
        index += mark[0].length - 1;
        continue;
      }
    }
    const char = text[index]!;
    if (/\s/.test(char)) {
      if (value !== "" && !value.endsWith(" ")) {
        value += " ";
        at.push(index);
      }
      continue;
    }
    for (const lower of char.toLowerCase()) {
      value += lower;
      at.push(index);
    }
  }
  return { value, at };
}

/**
 * Where in `text` the hit's snippet is (a full-text fragment, or the passage
 * semantic search found): the whole snippet when the text has it (a passage
 * may contain "…" itself), else each of its pieces ("…" separates fragments)
 * as a span, found whole or by its start and end.
 */
function snippetSpans(text: string, snippet: string): Block[] {
  const { value, at } = normalize(text);
  const spans: Block[] = [];
  const add = (from: number, to: number) => spans.push({ start: at[from]!, end: at[to - 1]! + 1 });
  const all = normalize(snippet.replace(/^[\s…]+|[\s…]+$/g, "")).value.trim();
  const found = all.length >= MIN_PIECE ? value.indexOf(all) : -1;
  if (found >= 0) {
    add(found, found + all.length);
    return spans;
  }
  for (const part of snippet.split("…")) {
    const piece = normalize(part).value.trim();
    if (piece.length < MIN_PIECE) continue;
    const whole = value.indexOf(piece);
    if (whole >= 0) {
      add(whole, whole + piece.length);
      continue;
    }
    const head = piece.slice(0, PROBE);
    const tail = piece.slice(-PROBE);
    const start = value.indexOf(head);
    const end = value.indexOf(tail, Math.max(start, 0));
    if (start >= 0 && end >= start && end - start <= piece.length * 2) add(start, end + tail.length);
    else {
      if (start >= 0) add(start, start + head.length);
      if (end >= 0) add(end, end + tail.length);
    }
  }
  return spans;
}

/** Where to end a block that starts at `start` and may be `longest` long: after a paragraph, a line or a word. */
function cutAt(text: string, start: number, longest: number): number {
  const window = text.slice(start, start + longest);
  for (const separator of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(separator);
    if (at > 0) return start + at + separator.length;
  }
  return start + longest;
}

/** `text.slice(start, end)` in blocks of at most `longest` characters. */
function split(text: string, start: number, end: number, longest: number): Block[] {
  const blocks: Block[] = [];
  while (end - start > longest) {
    const cut = cutAt(text, start, longest);
    blocks.push({ start, end: cut });
    start = cut;
  }
  if (end > start) blocks.push({ start, end });
  return blocks;
}

/**
 * Blocks of a text: its Markdown sections (each starts at a heading), a
 * longer one split after paragraphs (or lines, or words), and the first block
 * at most `first` long.
 */
function blocksOf(text: string, longest: number, first: number): Block[] {
  const starts = [0, ...[...text.matchAll(/\n(?=#{1,6} )/g)].map((match) => match.index + 1), text.length];
  const blocks = starts
    .slice(0, -1)
    .flatMap((start, index) => split(text, start, starts[index + 1]!, longest));
  const [head] = blocks;
  if (head && head.end - head.start > first) blocks.splice(0, 1, ...split(text, head.start, head.end, first));
  return blocks.filter((block) => text.slice(block.start, block.end).trim() !== "");
}

/** Longest a matched span grows to whole lines, on each side. */
const LINE_REACH = 300;

/** A span grown to the start and end of its lines (within `LINE_REACH`), at most `longest` long. */
function lineSpan(text: string, span: Block, longest: number): Block {
  const before = text.lastIndexOf("\n", span.start - 1);
  const after = text.indexOf("\n", span.end);
  const start = before >= 0 && span.start - before <= LINE_REACH ? before + 1 : span.start;
  const end = after >= 0 && after - span.end <= LINE_REACH ? after : span.end;
  return { start, end: Math.min(end, start + longest) };
}

/**
 * The text of some parts, in the text's order: overlapping or touching
 * parts as one, "…" for left-out text between them and after the last.
 */
function render(text: string, parts: Block[]): string {
  const sorted = [...parts].sort((a, b) => a.start - b.start);
  let excerpt = "";
  let end = -1;
  for (const part of sorted) {
    if (end >= 0 && part.start <= end) {
      if (part.end > end) excerpt += text.slice(end, part.end);
    } else if (end < 0) excerpt = text.slice(part.start, part.end);
    else {
      const between = text.slice(end, part.start);
      const next = text.slice(part.start, part.end).trimStart();
      excerpt =
        between.trim() === ""
          ? excerpt + (between.includes("\n") ? "\n\n" : " ") + next
          : excerpt.trimEnd() + GAP + next;
    }
    end = Math.max(end, part.end);
  }
  if (text.slice(end).trim() !== "") excerpt = `${excerpt.trimEnd()}\n\n…`;
  return excerpt.trim();
}

/**
 * What a bot reads of an item, at most `max` characters: the whole text when
 * it fits; otherwise its start (the title and what the page is for), then
 * the text the search matched (`snippet`: the hit's fragment or passage),
 * then the blocks around it, then the blocks with most of the question's
 * words, then the other blocks in the page's order while they fit. The parts
 * keep the page's order; "…" marks what was left out. A bot asked about a
 * page's last section (a tool's limits at the end of a long page) then reads
 * that section, also when the question's words are not on the page but its
 * meaning is.
 */
export function excerptFor(text: string, query: string, max: number, snippet = ""): string {
  if (text.length <= max) return text;
  const blocks = blocksOf(text, Math.floor(max / 2), Math.floor(max / 4));
  if (blocks.length === 0) return text.slice(0, max);
  const words = wordsFor(query);
  const spans = snippetSpans(text, snippet).map((span) => lineSpan(text, span, Math.floor(max / 2)));
  const overlaps = (block: Block) => spans.some((span) => span.start < block.end && span.end > block.start);
  const scores = blocks.map((block) => {
    const lower = text.slice(block.start, block.end).toLowerCase();
    return words.filter((word) => lower.includes(word)).length;
  });
  const rest = blocks.slice(1);
  const candidates = [
    ...spans,
    ...rest.filter(overlaps),
    ...rest
      .map((block, index) => ({ block, score: scores[index + 1]! }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.block.start - b.block.start)
      .map(({ block }) => block),
    ...rest,
  ];
  const chosen: Block[] = [blocks[0]!];
  for (const candidate of candidates) {
    if (render(text, [...chosen, candidate]).length <= max) chosen.push(candidate);
  }
  return render(text, chosen).slice(0, max);
}
