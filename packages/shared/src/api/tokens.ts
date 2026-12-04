import { z } from "zod";
import { idSchema } from "./common";

/** A personal access token: an AI agent or script acts as its owner and sees what they see. */
export const tokenSchema = z.object({
  id: idSchema,
  name: z.string(),
  /** The first characters, to recognize it. */
  prefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});
export type Token = z.infer<typeof tokenSchema>;
export const tokenListSchema = z.object({ items: z.array(tokenSchema) });

export const tokenCreateSchema = z.object({
  name: z.string().trim().min(1, "Add a name, e.g. the agent that uses it").max(80),
  /** Days until it stops working; null: never. */
  expiresInDays: z.number().int().min(1).max(3650).nullable().default(90),
});
export type TokenCreate = z.infer<typeof tokenCreateSchema>;

/** The new token. `secret` is shown once and never stored. */
export const tokenCreatedSchema = tokenSchema.extend({ secret: z.string() });
export type TokenCreated = z.infer<typeof tokenCreatedSchema>;

/**
 * A source a service token may read. It reads it only while the source is
 * on (`enabled`) and open to bots (`serviceAccess`).
 */
export const tokenSourceSchema = z.object({
  id: idSchema,
  slug: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  serviceAccess: z.boolean(),
});
export type TokenSource = z.infer<typeof tokenSourceSchema>;

/**
 * A service token for bots such as the Support Agent (read only, the sources
 * chosen for it), or a SCIM token for an identity system such as IAM
 * (admins).
 */
export const serviceTokenSchema = tokenSchema.extend({
  createdBy: z.string().nullable(),
  /** Service tokens: the sources it may read, in the source order. SCIM tokens: none. */
  sources: z.array(tokenSourceSchema),
});
export type ServiceToken = z.infer<typeof serviceTokenSchema>;
export const serviceTokenListSchema = z.object({ items: z.array(serviceTokenSchema) });
export const serviceTokenCreatedSchema = serviceTokenSchema.extend({ secret: z.string() });

/** The sources a service token may read: each must be open to bots (_Bots may read it_). */
const tokenSourceIdsSchema = z
  .array(idSchema, { error: "Choose at least one source" })
  .min(1, "Choose at least one source")
  .max(1000)
  .transform((ids) => [...new Set(ids)]);

export const serviceTokenCreateSchema = tokenCreateSchema.extend({ sourceIds: tokenSourceIdsSchema });
export type ServiceTokenCreate = z.infer<typeof serviceTokenCreateSchema>;

/** Changes the sources of a service token; the token itself stays the same. */
export const serviceTokenUpdateSchema = z.object({ sourceIds: tokenSourceIdsSchema });
export type ServiceTokenUpdate = z.infer<typeof serviceTokenUpdateSchema>;

/** An app connected through OAuth (Claude, ChatGPT, Le Chat, …). */
export const connectedAppSchema = z.object({
  id: idSchema,
  clientName: z.string(),
  /** Where the app sends people back after sign-in, as a host name. */
  redirectHost: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type ConnectedApp = z.infer<typeof connectedAppSchema>;
export const connectedAppListSchema = z.object({ items: z.array(connectedAppSchema) });

/** The consent screen of an OAuth sign-in. */
export const oauthRequestSchema = z.object({
  id: idSchema,
  /** The name the app gave itself; nobody checked it. */
  clientName: z.string(),
  /** The host that publishes the app's metadata document (its client_id); null for apps that registered themselves. */
  clientHost: z.string().nullable(),
  /** Where the browser goes after the decision: the host, with the scheme when it is not https. */
  redirectHost: z.string(),
  /** How the app registered: dynamic registration or a client metadata document. */
  registration: z.enum(["dynamic", "metadata_document"]),
  expiresAt: z.string(),
});
export type OauthRequest = z.infer<typeof oauthRequestSchema>;

export const oauthDecisionSchema = z.object({ redirectUrl: z.string() });

/** How to connect agents; shown on the settings page. */
export const connectInfoSchema = z.object({
  appUrl: z.string(),
  mcpUrl: z.string(),
});
export type ConnectInfo = z.infer<typeof connectInfoSchema>;
