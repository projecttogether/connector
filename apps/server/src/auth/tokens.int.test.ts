import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { auditLog, credentials, serviceTokenSources, users } from "../db/schema";
import { createSource, createUser, request, resetDatabase } from "../test/helpers";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

describe("tokens", () => {
  beforeEach(resetDatabase);

  it("creates, lists and revokes personal tokens in the web app only", async () => {
    const ada = await createUser({ name: "Ada" });
    const created = await request("POST", "/api/v1/tokens", {
      userId: ada.id,
      body: { name: "Claude Code", expiresInDays: 30 },
    });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^cn_pat_/);
    expect(created.body.prefix).toMatch(/^cn_pat_.{4}…$/);
    expect(new Date(created.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const stored = await getDb().select().from(credentials).where(eq(credentials.id, created.body.id));
    expect(stored[0]?.tokenHash).not.toContain(created.body.secret);

    // The token works as an agent of Ada: it reads, but cannot manage tokens.
    const token = created.body.secret as string;
    expect((await request("GET", "/api/v1/me", { token })).body).toMatchObject({ id: ada.id });
    expect((await request("GET", "/api/v1/tokens", { token })).status).toBe(403);
    expect((await request("GET", "/api/v1/connect-info", { token })).body).toEqual({
      appUrl: "http://localhost:3000",
      mcpUrl: "http://localhost:3000/mcp",
    });

    const list = await request("GET", "/api/v1/tokens", { userId: ada.id });
    expect(list.body.items).toEqual([expect.objectContaining({ id: created.body.id, name: "Claude Code" })]);
    expect(list.body.items[0].secret).toBeUndefined();

    // Others cannot revoke it; Ada can.
    const other = await createUser();
    expect((await request("DELETE", `/api/v1/tokens/${created.body.id}`, { userId: other.id })).status).toBe(
      404,
    );
    expect((await request("DELETE", `/api/v1/tokens/${created.body.id}`, { userId: ada.id })).status).toBe(
      204,
    );
    expect((await request("GET", "/api/v1/me", { token })).status).toBe(401);
  });

  it("stops tokens of blocked people and expired tokens", async () => {
    const ada = await createUser();
    const token = (
      await request("POST", "/api/v1/tokens", {
        userId: ada.id,
        body: { name: "Agent", expiresInDays: null },
      })
    ).body.secret as string;
    expect((await request("GET", "/api/v1/me", { token })).status).toBe(200);
    await getDb().update(users).set({ blockedAt: new Date() }).where(eq(users.id, ada.id));
    expect((await request("GET", "/api/v1/me", { token })).status).toBe(401);
    await getDb().update(users).set({ blockedAt: null }).where(eq(users.id, ada.id));
    await getDb()
      .update(credentials)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await request("GET", "/api/v1/me", { token })).status).toBe(401);
  });

  it("lets admins manage service tokens", async () => {
    const admin = await createUser({ isAdmin: true, email: "admin@example.org" });
    const person = await createUser();
    const logbook = await createSource({ kind: "logbook", name: "Logbook", config: {}, serviceAccess: true });
    expect(
      (
        await request("POST", "/api/v1/admin/service-tokens", {
          userId: person.id,
          body: { name: "Bot", sourceIds: [logbook.id] },
        })
      ).status,
    ).toBe(403);
    const created = await request("POST", "/api/v1/admin/service-tokens", {
      userId: admin.id,
      body: { name: "Support bot", expiresInDays: null, sourceIds: [logbook.id] },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Support bot",
      createdBy: "admin@example.org",
      expiresAt: null,
      sources: [{ id: logbook.id, slug: "logbook", name: "Logbook", enabled: true, serviceAccess: true }],
    });
    const secret = created.body.secret as string;
    expect(secret).toMatch(/^cn_svc_/);
    expect((await request("GET", "/api/v1/sources", { token: secret })).status).toBe(200);
    expect(
      (
        await request("POST", "/api/v1/proposals", {
          token: secret,
          body: { title: "x", description: "y", newPage: { space: "it", path: "x", title: "X", body: "" } },
        })
      ).status,
    ).toBe(403);
    expect((await request("GET", "/api/v1/people?q=a", { token: secret })).status).toBe(403);
    expect((await request("GET", "/api/v1/me", { token: secret })).status).toBe(403);

    const list = await request("GET", "/api/v1/admin/service-tokens", { userId: admin.id });
    expect(list.body.items).toHaveLength(1);
    expect(
      (await request("DELETE", `/api/v1/admin/service-tokens/${created.body.id}`, { userId: admin.id }))
        .status,
    ).toBe(204);
    expect((await request("GET", "/api/v1/sources", { token: secret })).status).toBe(401);
    const entries = await getDb().select().from(auditLog);
    expect(entries.map((entry) => entry.action).sort()).toEqual([
      "service_token.create",
      "service_token.revoke",
    ]);

    // An admin's personal token is an agent: no admin rights.
    const adminToken = (
      await request("POST", "/api/v1/tokens", { userId: admin.id, body: { name: "Agent" } })
    ).body.secret;
    expect((await request("GET", "/api/v1/admin/service-tokens", { token: adminToken })).status).toBe(403);
  });

  it("lets admins choose the sources a service token reads, and change them later", async () => {
    const admin = await createUser({ isAdmin: true });
    const itkb = await createSource({
      kind: "itkb",
      name: "IT Knowledge Base",
      config: { baseUrl: "https://it.example.org" },
      serviceAccess: true,
    });
    const logbook = await createSource({ kind: "logbook", name: "Logbook", config: {}, serviceAccess: true });
    const library = await createSource({ kind: "library", name: "Library", config: {} });
    const create = (body: Record<string, unknown>) =>
      request("POST", "/api/v1/admin/service-tokens", { userId: admin.id, body });
    const change = (id: string, sourceIds: unknown, userId = admin.id) =>
      request("PATCH", `/api/v1/admin/service-tokens/${id}`, { userId, body: { sourceIds } });
    const reads = async (token: string) =>
      (await request("GET", "/api/v1/sources", { token })).body.items.map(
        (item: { slug: string }) => item.slug,
      );

    // A service token reads only what it was given, and only sources open to bots.
    expect((await create({ name: "IT bot" })).body.error.fields).toEqual({
      sourceIds: "Choose at least one source",
    });
    expect((await create({ name: "IT bot", sourceIds: [] })).body.error.fields).toEqual({
      sourceIds: "Choose at least one source",
    });
    expect((await create({ name: "IT bot", sourceIds: [library.id] })).body.error.fields).toEqual({
      sourceIds: "“Library” is not open to bots. Turn on “Bots may read it” for it first.",
    });
    expect(
      (await create({ name: "IT bot", sourceIds: ["00000000-0000-4000-8000-000000000000"] })).body.error
        .fields,
    ).toEqual({ sourceIds: "A chosen source no longer exists" });
    expect(await getDb().select().from(credentials)).toHaveLength(0);

    const itBot = await create({ name: "IT bot", expiresInDays: null, sourceIds: [itkb.id, itkb.id] });
    expect(itBot.status).toBe(201);
    expect(itBot.body.sources.map((source: { slug: string }) => source.slug)).toEqual(["itkb"]);
    const hrBot = await create({ name: "HR bot", expiresInDays: null, sourceIds: [logbook.id] });
    expect(await reads(itBot.body.secret)).toEqual(["itkb"]);
    expect(await reads(hrBot.body.secret)).toEqual(["logbook"]);

    // Changed later: the same token reads the new sources at its next request; other tokens stay.
    const both = await change(itBot.body.id, [logbook.id, itkb.id]);
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ id: itBot.body.id, name: "IT bot" });
    expect(both.body.sources.map((source: { slug: string }) => source.slug)).toEqual(["itkb", "logbook"]);
    expect(await reads(itBot.body.secret)).toEqual(["itkb", "logbook"]);
    expect((await change(itBot.body.id, [logbook.id])).status).toBe(200);
    expect(await reads(itBot.body.secret)).toEqual(["logbook"]);
    expect(await reads(hrBot.body.secret)).toEqual(["logbook"]);
    const listed = await request("GET", "/api/v1/admin/service-tokens", { userId: admin.id });
    expect(
      listed.body.items.map((token: { name: string; sources: { slug: string }[] }) => [
        token.name,
        token.sources.map((source) => source.slug),
      ]),
    ).toEqual([
      ["HR bot", ["logbook"]],
      ["IT bot", ["logbook"]],
    ]);

    // Closed to bots: no token reads it, but it stays with the tokens that had it.
    await request("PATCH", `/api/v1/admin/sources/${logbook.id}`, {
      userId: admin.id,
      body: { serviceAccess: false },
    });
    expect(await reads(itBot.body.secret)).toEqual([]);
    expect((await change(itBot.body.id, [logbook.id])).body.sources).toEqual([
      expect.objectContaining({ slug: "logbook", serviceAccess: false }),
    ]);
    expect((await change(itBot.body.id, [logbook.id, library.id])).body.error.fields).toEqual({
      sourceIds: "“Library” is not open to bots. Turn on “Bots may read it” for it first.",
    });
    expect((await change(itBot.body.id, [])).status).toBe(422);
    await request("PATCH", `/api/v1/admin/sources/${logbook.id}`, {
      userId: admin.id,
      body: { serviceAccess: true },
    });
    expect(await reads(itBot.body.secret)).toEqual(["logbook"]);

    // Only admins, only service tokens that are not revoked.
    const person = await createUser();
    expect((await change(itBot.body.id, [itkb.id], person.id)).status).toBe(403);
    const scim = await request("POST", "/api/v1/admin/scim-tokens", {
      userId: admin.id,
      body: { name: "IAM" },
    });
    expect((await change(scim.body.id, [itkb.id])).status).toBe(404);
    expect(scim.body.sources).toEqual([]);

    // Every change is in the audit log, with the sources by name.
    const summaries = (await getDb().select().from(auditLog).orderBy(auditLog.createdAt)).map(
      (entry) => entry.summary,
    );
    expect(summaries).toEqual(
      expect.arrayContaining([
        "Created the service token “IT bot” to read IT Knowledge Base",
        "Changed what the service token “IT bot” reads: added Logbook",
        "Changed what the service token “IT bot” reads: removed IT Knowledge Base",
      ]),
    );
    expect(summaries.filter((summary) => summary.startsWith("Changed what"))).toHaveLength(2);

    // A removed source leaves the tokens; a revoked token keeps nothing that reads.
    expect(
      (await request("DELETE", `/api/v1/admin/sources/${logbook.id}`, { userId: admin.id })).status,
    ).toBe(204);
    expect((await request("GET", "/api/v1/admin/service-tokens", { userId: admin.id })).body.items).toEqual([
      expect.objectContaining({ name: "HR bot", sources: [] }),
      expect.objectContaining({ name: "IT bot", sources: [] }),
    ]);
    expect(await getDb().select().from(serviceTokenSources)).toHaveLength(0);
    await request("DELETE", `/api/v1/admin/service-tokens/${itBot.body.id}`, { userId: admin.id });
    expect((await change(itBot.body.id, [itkb.id])).status).toBe(404);
  });

  it("lets admins manage SCIM tokens, which work only at /scim/v2", async () => {
    const admin = await createUser({ isAdmin: true });
    const created = await request("POST", "/api/v1/admin/scim-tokens", {
      userId: admin.id,
      body: { name: "IAM", expiresInDays: null },
    });
    expect(created.status).toBe(201);
    const secret = created.body.secret as string;
    expect(secret).toMatch(/^cn_scim_/);
    expect((await request("GET", "/api/v1/sources", { token: secret })).status).toBe(401);
    expect((await request("GET", "/scim/v2/Users", { token: secret })).status).toBe(200);
    expect((await request("GET", "/api/v1/admin/scim-tokens", { userId: admin.id })).body.items).toHaveLength(
      1,
    );
    expect(
      (await request("DELETE", `/api/v1/admin/scim-tokens/${created.body.id}`, { userId: admin.id })).status,
    ).toBe(204);
    expect((await request("GET", "/scim/v2/Users", { token: secret })).status).toBe(401);
  });
});
