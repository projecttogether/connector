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
 * semantic search found): each of its pieces ("…" separates fragments) as a
 * span, found whole or by its start and end.
 */
function snippetSpans(text: string, snippet: string): Block[] {
  const { value, at } = normalize(text);
  const spans: Block[] = [];
  const add = (from: number, to: number) => spans.push({ start: at[from]!, end: at[to - 1]! + 1 });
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

/**
 * What a bot reads of an item, at most `max` characters: the whole text when
 * it fits; otherwise its start (the title and what the page is for), then
 * the blocks the search matched (`snippet`: the hit's fragment or passage),
 * then the blocks with most of the question's words, then the other blocks
 * in the page's order while they fit. The blocks keep the page's order; "…"
 * marks what was left out. A bot asked about a page's last section (a
 * tool's limits at the end of a long page) then reads that section, also
 * when the question's words are not on the page but its meaning is.
 */
export function excerptFor(text: string, query: string, max: number, snippet = ""): string {
  if (text.length <= max) return text;
  const blocks = blocksOf(text, Math.floor(max / 2), Math.floor(max / 4));
  if (blocks.length === 0) return text.slice(0, max);
  const words = wordsFor(query);
  const spans = snippetSpans(text, snippet);
  const matched = blocks.map((block) =>
    spans.some((span) => span.start < block.end && span.end > block.start),
  );
  const scores = blocks.map((block) => {
    const lower = text.slice(block.start, block.end).toLowerCase();
    return words.filter((word) => lower.includes(word)).length;
  });
  const chosen = new Set([0]);
  let size = blocks[0]!.end - blocks[0]!.start;
  const take = (index: number) => {
    const length = blocks[index]!.end - blocks[index]!.start;
    if (chosen.has(index) || size + GAP.length + length > max) return;
    chosen.add(index);
    size += GAP.length + length;
  };
  const rest = blocks.map((_, index) => index).filter((index) => index > 0);
  rest.filter((index) => matched[index]).forEach(take);
  rest
    .filter((index) => scores[index]! > 0)
    .sort((a, b) => scores[b]! - scores[a]! || a - b)
    .forEach(take);
  rest.forEach(take);
  let excerpt = "";
  let end = 0;
  for (const index of [...chosen].sort((a, b) => a - b)) {
    const block = blocks[index]!;
    const between = text.slice(end, block.start);
    excerpt =
      excerpt === "" || between.trim() === ""
        ? excerpt + between + text.slice(block.start, block.end)
        : excerpt.trimEnd() + GAP + text.slice(block.start, block.end).trimStart();
    end = block.end;
  }
  return excerpt.trim().slice(0, max);
}
