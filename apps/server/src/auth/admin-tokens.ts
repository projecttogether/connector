import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type {
  ServiceToken,
  ServiceTokenUpdate,
  TokenCreate,
  TokenCreated,
  TokenSource,
} from "@connector/shared/api/tokens";
import type { Db, DbOrTx } from "../db/client";
import { credentials, serviceTokenSources, sources, users } from "../db/schema";
import { audit } from "../core/audit";
import { notFound, validationError } from "../http/errors";
import { inSourceOrder } from "../sources/service";
import type { SourceRow } from "../sources/types";
import { expiryIn, issueCredential, tokenView } from "./credentials";
import { isOperator, type Actor } from "./principal";

/*
 * Admin tokens: service tokens (bots) and SCIM tokens (identity systems).
 * The admin pages and the operator command (`cli tokens`) run the same code.
 * A service token reads only the sources an admin chose for it, and of those
 * only the ones open to bots (`mayUse`).
 */

export const ADMIN_TOKEN_KINDS = ["service", "scim"] as const;
export type AdminTokenKind = (typeof ADMIN_TOKEN_KINDS)[number];

const LABELS: Record<AdminTokenKind, string> = { service: "service token", scim: "SCIM token" };

/** Who created a token that was made with the operator command. */
const OPERATOR_LABEL = "Operator";

const tokenSource = (row: SourceRow): TokenSource => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  enabled: row.enabled,
  serviceAccess: row.serviceAccess,
});

/** The sources chosen for each of the tokens, in the source order. */
async function sourcesOfTokens(db: DbOrTx, ids: string[]): Promise<Map<string, SourceRow[]>> {
  const byToken = new Map<string, SourceRow[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return byToken;
  const rows = await db
    .select({ credentialId: serviceTokenSources.credentialId, source: sources })
    .from(serviceTokenSources)
    .innerJoin(sources, eq(sources.id, serviceTokenSources.sourceId))
    .where(inArray(serviceTokenSources.credentialId, ids));
  for (const row of rows) byToken.get(row.credentialId)?.push(row.source);
  for (const [id, list] of byToken) byToken.set(id, inSourceOrder(list));
  return byToken;
}

/** The tokens of a kind that are not revoked, newest first; `id` picks one. */
async function adminTokens(db: Db, kind: AdminTokenKind, id?: string): Promise<ServiceToken[]> {
  const rows = await db
    .select({ credential: credentials, createdBy: users.email })
    .from(credentials)
    .leftJoin(users, eq(users.id, credentials.createdById))
    .where(
      and(
        eq(credentials.kind, kind),
        isNull(credentials.revokedAt),
        id === undefined ? undefined : eq(credentials.id, id),
      ),
    )
    .orderBy(desc(credentials.createdAt));
  const chosen =
    kind === "service"
      ? await sourcesOfTokens(
          db,
          rows.map((row) => row.credential.id),
        )
      : new Map();
  return rows.map((row) => ({
    ...tokenView(row.credential),
    createdBy: row.credential.createdByOperator ? OPERATOR_LABEL : row.createdBy,
    sources: (chosen.get(row.credential.id) ?? []).map(tokenSource),
  }));
}

/** The tokens of a kind that are not revoked, newest first. */
export function listAdminTokens(db: Db, kind: AdminTokenKind): Promise<ServiceToken[]> {
  return adminTokens(db, kind);
}

/**
 * The sources of `ids` for a service token. Each must exist, and each one the
 * token does not read yet must be open to bots: a source closed to bots
 * stays with a token that had it, but no token gets it anew.
 */
async function chooseSources(tx: DbOrTx, ids: string[], current: Set<string>): Promise<SourceRow[]> {
  const rows = ids.length > 0 ? await tx.select().from(sources).where(inArray(sources.id, ids)) : [];
  if (rows.length !== ids.length) throw validationError({ sourceIds: "A chosen source no longer exists" });
  const closed = rows.find((row) => !row.serviceAccess && !current.has(row.id));
  if (closed) {
    throw validationError({
      sourceIds: `“${closed.name}” is not open to bots. Turn on “Bots may read it” for it first.`,
    });
  }
  return inSourceOrder(rows);
}

const names = (rows: SourceRow[]) => rows.map((row) => row.name).join(", ");

/** A new token; `secret` is shown once and never stored. A service token needs its sources. */
export async function createAdminToken(
  db: Db,
  actor: Actor,
  kind: AdminTokenKind,
  input: TokenCreate & { sourceIds?: string[] },
): Promise<ServiceToken & TokenCreated> {
  const user = isOperator(actor) ? null : actor;
  const sourceIds = kind === "service" ? [...new Set(input.sourceIds ?? [])] : [];
  if (kind === "service" && sourceIds.length === 0) {
    throw validationError({ sourceIds: "Choose at least one source" });
  }
  const created = await db.transaction(async (tx) => {
    const chosen = kind === "service" ? await chooseSources(tx, sourceIds, new Set()) : [];
    const issued = await issueCredential(tx, {
      kind,
      name: input.name,
      userId: null,
      createdById: user?.id ?? null,
      createdByOperator: isOperator(actor),
      expiresAt: expiryIn(input.expiresInDays),
    });
    if (chosen.length > 0) {
      await tx
        .insert(serviceTokenSources)
        .values(chosen.map((source) => ({ credentialId: issued.id, sourceId: source.id })));
    }
    await audit(tx, actor, {
      action: `${kind}_token.create`,
      entityType: `${kind}_token`,
      entityId: issued.id,
      summary:
        kind === "service"
          ? `Created the ${LABELS[kind]} “${input.name}” to read ${names(chosen)}`
          : `Created the ${LABELS[kind]} “${input.name}”`,
    });
    return { ...issued, chosen };
  });
  const [row] = await db.select().from(credentials).where(eq(credentials.id, created.id));
  return {
    ...tokenView(row!),
    createdBy: user?.email ?? OPERATOR_LABEL,
    sources: created.chosen.map(tokenSource),
    secret: created.secret,
  };
}

/**
 * Changes which sources a service token reads, at once: its next request
 * reads the new ones. The token itself stays the same.
 */
export async function updateServiceToken(
  db: Db,
  actor: Actor,
  id: string,
  input: ServiceTokenUpdate,
): Promise<ServiceToken> {
  const sourceIds = [...new Set(input.sourceIds)];
  if (sourceIds.length === 0) throw validationError({ sourceIds: "Choose at least one source" });
  await db.transaction(async (tx) => {
    // One change at a time per token: the second waits and sees the first.
    const [token] = await tx
      .select({ id: credentials.id, name: credentials.name })
      .from(credentials)
      .where(and(eq(credentials.id, id), eq(credentials.kind, "service"), isNull(credentials.revokedAt)))
      .for("update");
    if (!token) throw notFound("No such service token");
    const before = (await sourcesOfTokens(tx, [id])).get(id) ?? [];
    const chosen = await chooseSources(tx, sourceIds, new Set(before.map((source) => source.id)));
    const added = chosen.filter((source) => !before.some((old) => old.id === source.id));
    const removed = before.filter((old) => !chosen.some((source) => source.id === old.id));
    if (added.length === 0 && removed.length === 0) return;
    if (removed.length > 0) {
      await tx.delete(serviceTokenSources).where(
        and(
          eq(serviceTokenSources.credentialId, id),
          inArray(
            serviceTokenSources.sourceId,
            removed.map((source) => source.id),
          ),
        ),
      );
    }
    if (added.length > 0) {
      await tx
        .insert(serviceTokenSources)
        .values(added.map((source) => ({ credentialId: id, sourceId: source.id })))
        .onConflictDoNothing();
    }
    const changes = [
      added.length > 0 ? `added ${names(added)}` : null,
      removed.length > 0 ? `removed ${names(removed)}` : null,
    ].filter(Boolean);
    await audit(tx, actor, {
      action: "service_token.update",
      entityType: "service_token",
      entityId: id,
      summary: `Changed what the service token “${token.name}” reads: ${changes.join("; ")}`,
    });
  });
  const [token] = await adminTokens(db, "service", id);
  if (!token) throw notFound("No such service token");
  return token;
}

/** Ends a token for good. */
export async function revokeAdminToken(
  db: Db,
  actor: Actor,
  kind: AdminTokenKind,
  id: string,
): Promise<{ name: string }> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(credentials)
      .set({ revokedAt: new Date() })
      .where(and(eq(credentials.id, id), eq(credentials.kind, kind), isNull(credentials.revokedAt)))
      .returning({ id: credentials.id, name: credentials.name });
    if (!row) throw notFound(`No such ${LABELS[kind]}`);
    await audit(tx, actor, {
      action: `${kind}_token.revoke`,
      entityType: `${kind}_token`,
      entityId: row.id,
      summary: `Revoked the ${LABELS[kind]} “${row.name}”`,
    });
    return { name: row.name };
  });
}
