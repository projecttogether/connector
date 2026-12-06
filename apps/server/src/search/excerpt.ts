import { wordsOf } from "../sources/index-store";

const GAP = "\n\n…\n\n";

/** Shortest piece of a snippet worth looking for: shorter ones occur anywhere. */
const MIN_PIECE = 30;
/** How much of each piece is looked for, so that a cut or reflowed end still matches. */
const PROBE = 60;

/** Words of at least three letters, lower case: short ones match almost every text. */
function wordsFor(query: string): string[] {
  return wordsOf(query)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 3);
}

/** Text for comparing: lower case, no heading marks, one space for any whitespace. */
function normalized(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Probes for the part of the text a search matched: the start of each
 * paragraph or fragment of the hit's snippet (a full-text fragment, or the
 * passage semantic search found).
 */
function probesOf(snippet: string): string[] {
  return snippet
    .split(/\n\s*\n|…/)
    .map(normalized)
    .filter((piece) => piece.length >= MIN_PIECE)
    .map((piece) => piece.slice(0, PROBE));
}

/**
 * Blocks of a text: its Markdown sections (each starts at a heading), and a
 * section longer than `longest` split at its paragraphs, then cut.
 */
function blocksOf(text: string, longest: number): string[] {
  const blocks: string[] = [];
  for (const section of text.split(/\n(?=#{1,6} )/)) {
    if (section.length <= longest) {
      blocks.push(section);
      continue;
    }
    let current = "";
    for (const paragraph of section.split(/\n{2,}/)) {
      const next = current ? `${current}\n\n${paragraph}` : paragraph;
      if (next.length <= longest) {
        current = next;
        continue;
      }
      if (current) blocks.push(current);
      current = paragraph.slice(0, longest);
    }
    if (current) blocks.push(current);
  }
  return blocks.filter((block) => block.trim() !== "");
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
  const blocks = blocksOf(text, Math.floor(max / 2));
  if (blocks.length === 0) return text.slice(0, max);
  const words = wordsFor(query);
  const probes = probesOf(snippet);
  const normalizedBlocks = blocks.map(normalized);
  const matched = normalizedBlocks.map((block) => probes.some((probe) => block.includes(probe)));
  const scores = blocks.map((block) => {
    const lower = block.toLowerCase();
    return words.filter((word) => lower.includes(word)).length;
  });
  const first = blocks[0]!.slice(0, Math.floor(max / 4));
  const chosen = new Map<number, string>([[0, first]]);
  let size = first.length;
  const fits = (block: string) => size + GAP.length + block.length <= max;
  const take = (index: number) => {
    const block = blocks[index]!;
    if (chosen.has(index) || !fits(block)) return;
    chosen.set(index, block);
    size += GAP.length + block.length;
  };
  const rest = blocks.map((_, index) => index).filter((index) => index > 0);
  rest.filter((index) => matched[index]).forEach(take);
  rest
    .filter((index) => scores[index]! > 0)
    .sort((a, b) => scores[b]! - scores[a]! || a - b)
    .forEach(take);
  rest.forEach(take);
  const order = [...chosen.keys()].sort((a, b) => a - b);
  let excerpt = "";
  order.forEach((index, position) => {
    const joint = position === 0 ? "" : index === order[position - 1]! + 1 ? "\n\n" : GAP;
    excerpt += joint + chosen.get(index)!;
  });
  return excerpt.slice(0, max);
}
