import { inArray, or } from "drizzle-orm";
import {
  serviceTokenCreateSchema,
  serviceTokenUpdateSchema,
  tokenCreateSchema,
  type TokenSource,
} from "@connector/shared/api/tokens";
import { SOURCE_KIND_INFO } from "@connector/shared/sources";
import {
  ADMIN_TOKEN_KINDS,
  createAdminToken,
  listAdminTokens,
  revokeAdminToken,
  updateServiceToken,
  type AdminTokenKind,
} from "../auth/admin-tokens";
import { operator } from "../auth/principal";
import { config } from "../config";
import { getDb } from "../db/client";
import { sources } from "../db/schema";
import { notFound, parseWith } from "../http/errors";
import { getSource, kindOf, rotateWebhookSecret, webhookUrl } from "../sources/service";
import { UsageError, type CliIo } from "./io";
import { entryId, json, parse, printRows, UUID } from "./settings";

/*
 * `cli tokens …`: service tokens (bots) with the sources they read, SCIM
 * tokens (identity systems) and the webhook secrets of sources, as the admin
 * pages create them. A new one goes to stdout alone, once, so that `> file`
 * keeps only the token; notes go to stderr.
 */

const KINDS = [...ADMIN_TOKEN_KINDS, "webhook-secret"] as const;

const SERVICE_USAGE =
  "cli tokens create service --name <name> --sources <slug|id>[,…] [--expires-in-days <days>|never]";
const SCIM_USAGE = "cli tokens create scim --name <name> [--expires-in-days <days>|never]";
const UPDATE_USAGE = "cli tokens update <id> --sources <slug|id>[,…]";

const CREATE_USAGE = `${SERVICE_USAGE}\n       ${SCIM_USAGE}\n       cli tokens create webhook-secret --source <id>`;

const isAdminTokenKind = (kind: string): kind is AdminTokenKind =>
  (ADMIN_TOKEN_KINDS as readonly string[]).includes(kind);

const day = (value: string | null) => value?.slice(0, 10) ?? "never";

/**
 * The IDs of `--sources`: slugs or IDs, separated by commas, as `cli settings
 * list` shows them. None given: none, and the page's check says so.
 */
async function sourceIdsOf(value: string | boolean | undefined): Promise<string[]> {
  const refs =
    typeof value === "string"
      ? value
          .split(",")
          .map((ref) => ref.trim())
          .filter(Boolean)
      : [];
  if (refs.length === 0) return [];
  const ids = refs.filter((ref) => UUID.test(ref)).map((ref) => ref.toLowerCase());
  const rows = await getDb()
    .select({ id: sources.id, slug: sources.slug })
    .from(sources)
    .where(or(inArray(sources.slug, refs), ids.length > 0 ? inArray(sources.id, ids) : undefined));
  return refs.map((ref) => {
    const row = rows.find((source) => source.slug === ref || source.id === ref.toLowerCase());
    if (!row) throw notFound(`No source has the slug or ID “${ref}” (cli settings list shows them)`);
    return row.id;
  });
}

/** `itkb, handbook (closed to bots)`: what a service token reads. */
const sourceList = (list: TokenSource[]) =>
  list
    .map((source) =>
      !source.serviceAccess
        ? `${source.slug} (closed to bots)`
        : !source.enabled
          ? `${source.slug} (off)`
          : source.slug,
    )
    .join(", ");

async function createToken(kind: AdminTokenKind, args: string[], io: CliIo) {
  const usage = kind === "service" ? SERVICE_USAGE : SCIM_USAGE;
  const values = parse(
    args,
    {
      name: { type: "string" },
      "expires-in-days": { type: "string" },
      ...(kind === "service" ? { sources: { type: "string" } } : {}),
    },
    usage,
  );
  if (values.name === undefined) throw new UsageError("Name the token with --name, e.g. its bot.", usage);
  const days = values["expires-in-days"];
  if (days !== undefined && days !== "never" && !/^\d{1,9}$/.test(String(days))) {
    throw new UsageError("--expires-in-days takes a number of days or never.", usage);
  }
  const fields = {
    name: values.name,
    // Left out: the API's default.
    ...(days === undefined ? {} : { expiresInDays: days === "never" ? null : Number(days) }),
  };
  const input =
    kind === "service"
      ? parseWith(serviceTokenCreateSchema, {
          ...fields,
          sourceIds: await sourceIdsOf(values.sources),
        })
      : parseWith(tokenCreateSchema, fields);
  const created = await createAdminToken(getDb(), operator(`cli tokens create ${kind}`), kind, input);
  io.out(`${created.secret}\n`);
  const where =
    kind === "scim"
      ? `SCIM base URL: ${config().scimUrl}`
      : `Reads ${sourceList(created.sources)}. Search URL for bots: ${config().APP_URL}/api/v1/knowledge/search`;
  io.err(`Created ${created.name}. ID: ${created.id}, expires: ${day(created.expiresAt)}. ${where}\n`);
}

/** Changes the sources a service token reads, as the Service tokens page does. */
async function update(args: string[], io: CliIo) {
  const [value, ...rest] = args;
  const values = parse(rest, { sources: { type: "string" } }, UPDATE_USAGE);
  const id = entryId(value, UPDATE_USAGE);
  const input = parseWith(serviceTokenUpdateSchema, {
    sourceIds: await sourceIdsOf(values.sources),
  });
  const token = await updateServiceToken(getDb(), operator(`cli tokens update ${id}`), id, input);
  io.err(`${token.name} reads ${sourceList(token.sources)}.\n`);
}

/** A new webhook secret, as the guide's and the Sources page's button make it. */
async function createWebhookSecret(args: string[], io: CliIo) {
  const usage = "cli tokens create webhook-secret --source <id>";
  const values = parse(args, { source: { type: "string" } }, usage);
  if (values.source === undefined) {
    throw new UsageError("Name the source with --source (cli settings list shows the IDs).", usage);
  }
  const id = entryId(values.source, usage);
  const db = getDb();
  const source = await getSource(db, id);
  const actor = operator(`cli tokens create webhook-secret --source ${id}`);
  const { webhookSecret } = await rotateWebhookSecret(db, actor, id);
  io.out(`${webhookSecret}\n`);
  io.err(
    `New webhook secret for ${source.name}; it replaces the one before. ` +
      `In ${SOURCE_KIND_INFO[kindOf(source)].label}, set the URL ${webhookUrl(source.slug)} and this secret.\n`,
  );
}

async function list(args: string[], io: CliIo) {
  const values = parse(args, { json: { type: "boolean" } }, "cli tokens list [--json]");
  const tokens = [];
  for (const kind of ADMIN_TOKEN_KINDS) {
    for (const token of await listAdminTokens(getDb(), kind)) tokens.push({ kind, ...token });
  }
  if (values.json) {
    io.out(json(tokens));
    return;
  }
  if (tokens.length === 0) {
    io.out("No service or SCIM tokens.\n");
    return;
  }
  const now = Date.now();
  const rows = tokens.map((token) => ({
    label: `${token.kind} ${token.id}`,
    state: token.expiresAt && Date.parse(token.expiresAt) <= now ? "expired" : "active",
    hints: [
      token.name,
      token.prefix,
      ...(token.kind === "service" ? [`reads ${sourceList(token.sources) || "nothing"}`] : []),
      `created ${day(token.createdAt)}${token.createdBy ? ` by ${token.createdBy}` : ""}`,
      `last used ${day(token.lastUsedAt)}`,
      `expires ${day(token.expiresAt)}`,
    ],
  }));
  printRows(rows, io);
}

async function revoke(args: string[], io: CliIo) {
  const usage = "cli tokens revoke <id>";
  const [value, ...rest] = args;
  parse(rest, {}, usage);
  const id = entryId(value, usage);
  const db = getDb();
  for (const kind of ADMIN_TOKEN_KINDS) {
    if (!(await listAdminTokens(db, kind)).some((token) => token.id === id)) continue;
    const { name } = await revokeAdminToken(db, operator(`cli tokens revoke ${id}`), kind, id);
    io.err(`Revoked ${name}.\n`);
    return;
  }
  throw notFound("No such service or SCIM token");
}

/** `cli tokens …`. Returns the exit code. */
export async function tokensCommand(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  switch (command) {
    case "create": {
      const [kind, ...optionArgs] = rest;
      if (kind === undefined || kind.startsWith("-")) {
        throw new UsageError(`Name a kind: ${KINDS.join(", ")}.`, CREATE_USAGE);
      }
      if (kind === "webhook-secret") await createWebhookSecret(optionArgs, io);
      else if (isAdminTokenKind(kind)) await createToken(kind, optionArgs, io);
      else throw new UsageError(`Unknown kind. Kinds: ${KINDS.join(", ")}.`, CREATE_USAGE);
      return 0;
    }
    case "list":
      await list(rest, io);
      return 0;
    case "update":
      await update(rest, io);
      return 0;
    case "revoke":
      await revoke(rest, io);
      return 0;
    default:
      throw new UsageError(
        command ? "Unknown command." : "Name a command.",
        "cli tokens create|list|update|revoke",
      );
  }
}
