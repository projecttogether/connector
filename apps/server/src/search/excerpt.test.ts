import { describe, expect, it } from "vitest";
import { excerptFor } from "./excerpt";

const filler = (label: string, length: number) =>
  `## ${label}\n\n${"Background that answers nothing here. ".repeat(Math.ceil(length / 38)).slice(0, length)}`;

describe("excerptFor", () => {
  it("keeps a text that fits", () => {
    expect(excerptFor("# YAMM\n\nShort page.", "Yamm Limit", 4000)).toBe("# YAMM\n\nShort page.");
  });

  it("gives the section with the question's words, after the page's start, within the limit", () => {
    const text = [
      "# YAMM\n\nYAMM sends mail merges from Google Sheets.",
      filler("Set up", 3000),
      filler("Templates", 3000),
      "## Limits\n\nYAMM sends to at most 400 recipients a day; the quota resets at midnight.",
    ].join("\n\n");
    const excerpt = excerptFor(text, "Yamm Verteiler Limit Empfänger", 4000);
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.startsWith("# YAMM\n\nYAMM sends mail merges")).toBe(true);
    expect(excerpt).toContain("400 recipients a day");
    // The page's order stays: the start, then (after a gap) the limits.
    expect(excerpt.indexOf("# YAMM")).toBeLessThan(excerpt.indexOf("## Limits"));
    expect(excerpt).toContain("…");
  });

  it("falls back to the page's start when no section has the words", () => {
    const text = ["# Zoom\n\nIntro.", filler("A", 3000), filler("B", 3000)].join("\n\n");
    const excerpt = excerptFor(text, "Drucker Toner", 4000);
    expect(excerpt.startsWith("# Zoom\n\nIntro.")).toBe(true);
    expect(excerpt).toContain("## A");
    expect(excerpt.length).toBeLessThanOrEqual(4000);
  });

  it("splits a long text without headings at its paragraphs", () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) =>
      index === 55
        ? "Proton Pass shares the Zoom passkeys in the vault Zoom."
        : `Paragraph ${index} `.repeat(8),
    );
    const excerpt = excerptFor(paragraphs.join("\n\n"), "Proton Pass Zoom", 2000);
    expect(excerpt).toContain("shares the Zoom passkeys");
    expect(excerpt.length).toBeLessThanOrEqual(2000);
  });

  it("gives the part the search matched, also when the question's words are not on the page", () => {
    // A German question, an English page: the hit's passage (semantic search) locates the answer.
    const quota = `## Quota\n\nThe mailer sends to at most 400 recipients a day; the quota resets at midnight. ${"Details of the quota. ".repeat(60)}`;
    const text = [
      "# Mailer\n\nThe mail merge tool for newsletters.",
      filler("Set up", 1900),
      filler("Templates", 1900),
      filler("Reports", 1900),
      quota,
    ].join("\n\n");
    const passage =
      "Quota\n\nThe mailer sends to at most 400 recipients a day; the quota resets at midnight.";
    const excerpt = excerptFor(text, "Wie viele Empfänger pro Tag?", 4000, passage);
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.startsWith("# Mailer")).toBe(true);
    expect(excerpt).toContain("400 recipients a day");
    // Without the passage, the page's start and next sections come instead.
    expect(excerptFor(text, "Wie viele Empfänger pro Tag?", 4000)).not.toContain("400 recipients a day");
  });

  it("finds a full-text fragment despite other line breaks and the fragment marks", () => {
    const text = [
      "# VPN\n\nRemote access.",
      filler("Install", 3000),
      filler("Clients", 3000),
      "## Home office\n\nAt home, connect the VPN client\nbefore you open the file server.",
    ].join("\n\n");
    const fragment = "… At home, connect the VPN client before you open the file server …";
    expect(excerptFor(text, "Fernzugang", 4000, fragment)).toContain("before you open the file server");
  });

  it("gives every section a fragment spans, also one without the question's words", () => {
    const quota = `## Quota\n\nThe mailer sends to at most 400 recipients a day. ${"Details of the quota. ".repeat(60)}`;
    const text = [
      "# Mailer\n\nThe mail merge tool.",
      filler("Set up", 1900),
      filler("Templates", 1900),
      filler("Reports", 1900),
      quota,
    ].join("\n\n");
    // The fragment starts at the end of "Reports" and runs into "Quota", with spaces for line breaks.
    const fragment =
      "… here. Background that answers nothing here. ## Quota The mailer sends to at most 400 recipients …";
    const excerpt = excerptFor(text, "Versand Obergrenze", 4000, fragment);
    expect(excerpt).toContain("400 recipients a day");
    expect(excerpt.length).toBeLessThanOrEqual(4000);
  });

  it("keeps all of a long paragraph or table eligible, and marks what it leaves out", () => {
    const rows = Array.from({ length: 80 }, (_, index) =>
      index === 70
        ? "| Proton Pass | Zoom passkeys in the vault Zoom |"
        : `| Tool ${index} | Login with Google |`,
    );
    const text = `# Our software\n\nEvery tool and its login.\n\n${rows.join("\n")}\n\n## Contact\n\nAsk IT.`;
    const excerpt = excerptFor(text, "Proton Pass Zoom", 1200);
    expect(excerpt).toContain("Zoom passkeys in the vault Zoom");
    expect(excerpt.startsWith("# Our software")).toBe(true);
    expect(excerpt).toContain("…");
    expect(excerpt.length).toBeLessThanOrEqual(1200);
  });

  it("keeps the matched passage when the sections around it don't fit, and marks a cut end", () => {
    const intro = `# Mailer\n\n${"The mail merge tool for newsletters. ".repeat(26)}`;
    const setUp = `## Set up\n\n${"Install it from the Workspace Marketplace. ".repeat(46)}`;
    const quota = `## Quota\n\nThe mailer sends to at most 400 recipients a day. ${"Details of the quota. ".repeat(88)}`;
    const text = [intro, setUp, quota].join("\n\n");
    // A passage from the end of "Set up" into "Quota", as semantic search returns it.
    const passage = `${setUp.slice(-600)}\n\n${quota.slice(0, 600)}`.replace(/^#{1,6}\s+/gm, "");
    const excerpt = excerptFor(text, "Wie viele Empfänger?", 4000, passage);
    expect(excerpt).toContain("400 recipients a day");
    expect(excerpt.startsWith("# Mailer")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("finds a passage that contains an ellipsis itself", () => {
    const menu = "Open the menu at the top right of the mailer window and choose More";
    const rest = " to see every setting that the mailer offers for your account today.";
    const text = [
      "# Mailer\n\nThe mail merge tool.",
      `## Set up\n\n${menu}. ${"Install it from the Workspace Marketplace. ".repeat(43)}`,
      `## Templates\n\nClick Templates${rest} ${"Templates live in Drive. ".repeat(74)}`,
      `## Reports\n\n${"Reports come by email. ".repeat(30)}`,
      `## Quota\n\n${menu}…${rest}\n\nThe mailer sends to at most 400 recipients a day.`,
    ].join("\n\n");
    // Each half of the passage is also in an earlier section; the whole is only under "Quota".
    const passage = `${menu}…${rest}`;
    const excerpt = excerptFor(text, "Wie viele Empfänger?", 4000, passage);
    expect(excerpt).toContain("400 recipients a day");
  });
});
