import { describe, expect, it } from "vitest";
import { excerptFor } from "./excerpt";

const filler = (label: string, length: number) =>
  `## ${label}\n\n${"Background that answers nothing here. ".repeat(Math.ceil(length / 38)).slice(0, length)}`;

describe("excerptFor", () => {
  it("keeps a text that fits", () => {
    expect(excerptFor("# YAMM\n\nShort page.", 4000)).toBe("# YAMM\n\nShort page.");
  });

  it("gives the section the search matched, after the page's start, within the limit", () => {
    const text = [
      "# YAMM\n\nYAMM sends mail merges from Google Sheets.",
      filler("Set up", 3000),
      filler("Templates", 3000),
      "## Limits\n\nYAMM sends to at most 400 recipients a day; the quota resets at midnight.",
    ].join("\n\n");
    const excerpt = excerptFor(text, 4000, "YAMM sends to at most 400 recipients a day; the quota");
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.startsWith("# YAMM\n\nYAMM sends mail merges")).toBe(true);
    expect(excerpt).toContain("400 recipients a day");
    // The page's order stays: the start, then (after a gap) the limits.
    expect(excerpt.indexOf("# YAMM")).toBeLessThan(excerpt.indexOf("## Limits"));
    expect(excerpt).toContain("…");
  });

  it("gives the page's start, as before, when the search matched nothing in the text", () => {
    const text = ["# Zoom\n\nIntro.", filler("A", 3000), filler("B", 3000)].join("\n\n");
    const excerpt = excerptFor(text, 4000, "A summary sentence that is not in the text at all.");
    expect(excerpt.startsWith("# Zoom\n\nIntro.")).toBe(true);
    expect(excerpt).toContain("## A");
    expect(excerpt.length).toBeLessThanOrEqual(4000);
  });

  it("gives all of the start when the match is in it or there is none", () => {
    const text = "Submit the receipts to the finance team ".repeat(105);
    expect(excerptFor(text, 4000, "A summary that is not in the text.")).toBe(text.slice(0, 4000));
    expect(excerptFor(text, 4000, "the receipts to the finance team Submit the receipts")).toBe(
      text.slice(0, 4000),
    );
  });

  it("splits a long text without headings at its paragraphs", () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) =>
      index === 55
        ? "Proton Pass shares the Zoom passkeys in the vault Zoom."
        : `Paragraph ${index} `.repeat(8),
    );
    const excerpt = excerptFor(
      paragraphs.join("\n\n"),
      2000,
      "Proton Pass shares the Zoom passkeys in the vault Zoom.",
    );
    expect(excerpt).toContain("shares the Zoom passkeys");
    expect(excerpt.length).toBeLessThanOrEqual(2000);
  });

  it("gives the passage semantic search matched, also when the question's words are not on the page", () => {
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
    const excerpt = excerptFor(text, 4000, passage);
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.startsWith("# Mailer")).toBe(true);
    expect(excerpt).toContain("400 recipients a day");
    // Without the passage, the page's start and next sections come instead.
    expect(excerptFor(text, 4000)).not.toContain("400 recipients a day");
  });

  it("finds a full-text fragment despite other line breaks and the fragment marks", () => {
    const text = [
      "# VPN\n\nRemote access.",
      filler("Install", 3000),
      filler("Clients", 3000),
      "## Home office\n\nAt home, connect the VPN client\nbefore you open the file server.",
    ].join("\n\n");
    const fragment = "… At home, connect the VPN client before you open the file server …";
    expect(excerptFor(text, 4000, fragment)).toContain("before you open the file server");
  });

  it("gives every section a fragment spans", () => {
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
    const excerpt = excerptFor(text, 4000, fragment);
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
    const excerpt = excerptFor(text, 1200, "| Proton Pass | Zoom passkeys in the vault Zoom |");
    expect(excerpt).toContain("Zoom passkeys in the vault Zoom");
    expect(excerpt.startsWith("# Our software")).toBe(true);
    expect(excerpt).toContain("…");
    expect(excerpt.length).toBeLessThanOrEqual(1200);
  });

  it("keeps the matched passage when the sections around it don't fit, and marks a cut end", () => {
    const intro = `# Mailer\n\n${"The mail merge tool for newsletters. ".repeat(26)}`;
    const setUp = `## Set up\n\n${"Install it from the Workspace Marketplace. ".repeat(70)}`;
    const quota = `## Quota\n\nThe mailer sends to at most 400 recipients a day. ${"Details of the quota. ".repeat(150)}`;
    const text = [intro, setUp, quota].join("\n\n");
    // A passage from the end of "Set up" into "Quota", as semantic search returns it.
    const passage = `${setUp.slice(-600)}\n\n${quota.slice(0, 600)}`.replace(/^#{1,6}\s+/gm, "");
    const excerpt = excerptFor(text, 4000, passage);
    expect(excerpt).toContain("400 recipients a day");
    expect(excerpt.startsWith("# Mailer")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(4000);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("gives the parts both searches matched: the matching words and the semantic passage", () => {
    const text = [
      "# Tally\n\nForms and surveys.",
      "## Set up\n\nCreate a form in the Tally workspace of your team.",
      filler("Questions", 3000),
      filler("Sharing", 3000),
      "## Trash\n\nDeleted forms and their submissions stay in the trash for 90 days; restore them from there.",
    ].join("\n\n");
    const fragment = "Create a form in the Tally workspace of your team.";
    const passage =
      "Deleted forms and their submissions stay in the trash for 90 days; restore them from there.";
    // The words matched near the start: alone, they keep the excerpt at the page's start.
    expect(excerptFor(text, 4000, fragment)).not.toContain("90 days");
    const excerpt = excerptFor(text, 4000, fragment, passage);
    expect(excerpt).toContain("Tally workspace of your team");
    expect(excerpt).toContain("trash for 90 days");
    expect(excerpt.length).toBeLessThanOrEqual(4000);
  });

  it("gives a short semantic passage, whose words alone would be too short to look for", () => {
    const text = [
      "# Office\n\nThe Berlin office.",
      filler("Rooms", 3000),
      filler("Kitchen", 3000),
      "## Keys\n\nAsk reception for a key.",
    ].join("\n\n");
    // A page's last passage can be short: found whole, it still counts; a snippet that short does not.
    expect(excerptFor(text, 4000, "Ask reception for a key.")).not.toContain("Ask reception");
    expect(excerptFor(text, 4000, "", "Ask reception for a key.")).toContain("Ask reception for a key.");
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
    const excerpt = excerptFor(text, 4000, passage);
    expect(excerpt).toContain("400 recipients a day");
  });
});
