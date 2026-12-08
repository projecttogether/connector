# Architecture

How Connector works inside, for contributors. `AGENTS.md` has the
code rules; `docs/agents.md` explains agent access, `docs/sources.md` the
sources.

## Idea

Connector is the memory layer of the AI Operating System: it connects the
places where an organization keeps its knowledge (Handbook, Logbook,
Library, CRM, Notion, IT Knowledge Base) to the people and agents who work with it, and enforces who
may see what. Every kind of information keeps its home in its app:
Connector asks live sources at every request and keeps only an index of
what webhook sources send, replaced on every change and deleted on removal,
and of the Notion pages it reads every few minutes (Notion's API cannot
search the text of pages).

```text
 Claude · ChatGPT · Le Chat · Support Agent · browser
        │ MCP (OAuth 2.1) · REST · knowledge API
 ┌──────▼──────────────────────────────────────────┐
 │ Connector                                        │
 │  auth: OIDC sessions, tokens, OAuth server       │
 │  access: sources open to groups / service tokens │
 │  federation: ask every source, merge, cite        │
 │  index: webhook items, Notion pages (Postgres FTS)│
 │  directory: Keycloak sync, SCIM 2.0 server        │
 └──┬───────────┬────────────┬───────────┬──────────┘
    │ REST       │ webhook    │ webhook    │ REST
 Handbook     Logbook      Library      CRM
 (service token or the person's linked account)
```

## Concepts

- **Source**: one connected app (`sources`): kind, slug, address
  (`config.baseUrl`), encrypted credentials, access groups, whether service
  tokens may read it, the last check or delivery.
- **Adapter**: the code of one kind (`apps/server/src/sources/`):
  `check`, `search`, `fetch`, `recent`. Live adapters (Handbook, CRM) call
  the app's REST API; webhook adapters (Logbook, Library, IT Knowledge
  Base) read the index. Notion's adapter searches and reads pages from the
  index, which the worker fills (`sources/notion-sync.ts`), and asks Notion
  for checks, databases and their rows.
- **Item**: anything a source returns, with the ID
  `<source slug>:<type>:<id in the app>` (`packages/shared/src/sources.ts`).
- **Authority**: an item's level in the source order (rules, decision,
  knowledge, history, record, library). Adapters set it: Handbook pages in
  rule spaces are `rules`, Logbook decisions in force are `decision`.
- **Principal**: who asks (`auth/principal.ts`): a person (web session,
  personal token, connected app) with their groups, or a service token. The
  operator is not one: only `src/cli` creates it (a symbol no request can
  carry), and only admin changes and the audit log take it (`Actor`).
- **Source health**: how a source is doing (`sources/health.ts`), from its
  last check or delivery, agents' and bots' reads of it, and its
  credentials. Its state means the same on the status page, the home page
  and in `list_sources`; only admins get the problems behind it.

## Processes

One Docker image, one Node.js entry point (`apps/server/src/main.ts`);
`APP_ROLE` picks what runs:

- **web**: the Hono server: the JSON API under `/api/v1`, sign-in under
  `/api/auth` (Better Auth; only the routes of the sign-in flow), the OAuth
  server under `/.well-known/*` and `/oauth/*`, MCP at `/mcp`, SCIM at
  `/scim/v2`, webhooks at `/hooks/<slug>`, health checks under `/-/`, and
  the built web app.
- **worker**: syncs the Keycloak directory (`DIRECTORY=keycloak`), checks
  the live sources every `SOURCE_CHECK_MINUTES` for the status page,
  reads the Notion sources into the index (`NOTION_SYNC_MINUTES`),
  keeps Qdrant in step with the index (`QDRANT_URL`, every minute),
  rebuilds the index's search data when `SEARCH_LANGUAGES` changed, and
  removes
  expired OAuth requests and tokens, OAuth clients without a grant,
  unfinished account links, and old audit and activity entries.
- **migrate**: applies the Drizzle migrations under an advisory lock.
- **all**: web and worker in one process.

A deploy may restart web and worker at any time (SIGTERM). Web stops taking
connections and finishes the requests in progress; the longest, an agent's
proposal, takes up to 25 seconds (`longestRequestMs`), so `compose.yaml`
gives web 30 seconds to stop. The worker tells its running jobs to end and
waits for them (a Notion sync ends at its next request); a job cut short
starts over at the next start, and none leaves half a result: the index
rebuild stores its languages only at the end, the Keycloak sync is one
transaction, a Notion sync stores each page on its own and marks the
source read only when it has read every page, and the semantic sync marks
an item done only after Qdrant has its vectors. Logbook and Library send a delivery again until it is
answered with 200, with the item's whole current content.

The operator command (`apps/server/src/cli.ts`, `cli` in the image) is a
second entry point: `cli settings …` and `cli tokens …`
([Deployment](deployment.md#settings-from-the-command-line)) call the
functions that the admin routes call (`sources/service.ts`,
`auth/admin-tokens.ts`), log to stderr and exit. Every process reads the
sources from the database at each request, so nothing has to be told.

## Data

PostgreSQL holds everything (`apps/server/src/db/schema/`).

- `users` (+ Better Auth's `sessions`, `accounts`, `verifications`,
  `auth_rate_limits`): people who signed in or whom the directory knows;
  `is_admin`, `blocked_at` and `blocked_by` (`app` or `directory`),
  `sign_in_groups`, `title`, `directory_source` (`scim`, `keycloak`) and
  `directory_id`. The provider's tokens are removed after the sign-in check.
  Removed people keep their row under a `removed.invalid` address, so the
  logs still name someone; `removePerson` also takes their name and email
  out of `audit_log` and `activity`.
- `groups`, `group_members`: directory groups (`app`, `scim`, `keycloak`)
  with their identity system ID (`external_id`).
- `sources`: as above; `secret_encrypted` and `oauth_client_encrypted`
  (Connector's registration at a source's OAuth server) are AES-256-GCM
  with `ENCRYPTION_KEY` (`core/crypto.ts`).
- `items`: the index of webhook sources and of Notion's pages and tables:
  type, reference (`LB-12`), title, URL, summary, body, status, `in_force`,
  metadata, related references,
  `visibility` (`all` or `groups`) with `visibility_groups`
  (`group:<name>`, `kc:<Keycloak group ID>`), dates, `search_vector`;
  for semantic search `vectors_updated_at` and `vectors_hash`.
  `vector_removals`: removed items whose vectors Qdrant may still hold
  (a trigger on `items` adds them).
- `source_links`, `link_requests`: linked accounts (encrypted tokens) and
  links in progress (hashed state, encrypted PKCE verifier).
- `credentials`: personal tokens (`cn_pat_`), service tokens (`cn_svc_`),
  SCIM tokens (`cn_scim_`), OAuth access and refresh tokens (`cn_at_`,
  `cn_rt_`), as SHA-256 hashes. `service_token_sources`: the sources an
  admin chose for each service token. `oauth_clients`, `oauth_grants`,
  `oauth_requests`: the OAuth server.
- `activity`: what agents, personal tokens and bots asked (no results).
  `audit_log`: admin changes and directory changes, never secrets.
  `settings`: app state (search languages of the index, last directory
  sync, Qdrant's collection).

Qdrant (optional, [Semantic search](#semantic-search)) holds only vectors
derived from `items`: PostgreSQL stays the record.

## Access

`sources/service.ts` decides which sources a principal may use
(`mayUse`): enabled, and for a person no access groups or one of them
(`directory/groups.ts`, `inAnyGroup`: subgroups count; for the IT Knowledge
Base `inAnyGroupExactly`, as its site checks them); for a service token
`service_access` and the source chosen for the token
(`service_token_sources`, loaded with the token in `auth/credentials.ts`). Adapters run only through `sources/use.ts`: `useSources`
and `useSource` check `mayUse` themselves, so `fetch` of a closed source
answers 404 like an unknown item; admin pages and the worker use
`administerSource`, as Connector itself with the source's own credentials,
never a person's. Every use has a time budget and ends in an outcome (ok,
count, time, error), whether it worked or not, for the answer and the
activity log.

Inside a source:

- **Handbook**: the app decides. With a linked account, Connector calls
  Handbook as the person; else with the service token, which never sees
  drafts.
- **CRM**: the API key's sharing decides, Connector's access groups
  decide who sees the key's results.
- **Notion**: only pages of the source's databases, whatever else the
  integration sees (`notion.ts`, `pageDatabase`): the databases it names,
  and with `allShared` the ones Notion's search shares with the
  integration; Connector's access groups decide who sees them.
- **Logbook**: everyone with access reads every entry; drafts never arrive.
- **Library**: `visibility = groups` items match the caller's group names
  and Keycloak group IDs (`index-store.ts`, `visible`); service tokens see
  only `all`.
- **IT Knowledge Base**: public pages are `all`; every other page carries
  its groups as `group:<path>` and matches the caller's group paths
  exactly, as the site does; service tokens read the pages meant for all
  of the source's access groups (`serviceAudience`, `@>`). Pages not meant
  for answers are not kept.

Agents carry their person's groups (resolved on every request), so a person
removed from a group loses the source for their agents too. Blocking,
removal, a SCIM deactivation or a Keycloak deactivation revokes their
agents.

## Search

`search/federate.ts` asks every usable source at the same time
(`useSources`), each with its own `SOURCE_TIMEOUT_SECONDS` budget, and
reports each source's outcome. A failing or slow source never fails the
request.

- **Merge** (`mergeResults`): round-robin by each source's own rank; within
  a round the stronger authority first, then the source's place in the
  list. Each source's best answers lead; the source order decides ties.
- **Context** (`buildContext`): per source the best few, Handbook pages
  dated through `fetch`; grouped by authority; notes for decisions newer
  than pages, replaced decisions, and sources that did not answer.
- **Recent**: each adapter's changes since a date (Handbook `/recent`, the
  index's `changed_at`, also of Notion's pages), newest first. The CRM has
  none.
- **Notion** (`sources/notion.ts`): search, recent changes and reading a
  page use the index (`indexAdapter` with a `scope`: only items of the
  databases the source's settings name, or all with `allShared`, so a
  change to the settings applies before the next sync). A database item
  and its rows ask Notion: the tables and their fields (and, for filters by
  person, the workspace's people) are kept in memory for five minutes,
  keyed by the source's `updated_at`.
- **Rows** (`queryRows`, `POST /items/<id>/rows`): adapters with
  databases (`rows`, Notion) turn the filters and sorts into the app's
  query against the table's fields. A query that does not fit the table is
  answered as invalid (422), not as the source's failure, so a wrong
  filter does not make the source look failing; before refusing it,
  Connector reads the table from Notion again (a field may be new, or the
  table no longer shared), and a query Notion refuses (HTTP 400) is
  invalid too. The activity log keeps the filters like a search's words.
- **Index search** (`index-store.ts`): an item matches when it has any
  word of the search (`plainto_tsquery` of each word in each
  `SEARCH_LANGUAGES` configuration plus `simple`), leaving out words that a
  language counts as too common (`numnode` of the word is 0), or the whole
  `websearch_to_tsquery` (a search with a "quoted phrase" or a word left
  out, `-wifi`, uses only that).
  Ranking: an exact reference (`LB-12`) first, then items with every word,
  then by how many of the words they have, then `ts_rank`. Snippets from
  `ts_headline` of the summary, or of the text when only the text has the
  words, with `\u0002`/`\u0003` marks (stripped for agents and bots).
  With `QDRANT_URL`, semantic search runs alongside and the two lists are
  fused ([Semantic search](#semantic-search)).
- **Activity**: every read by an agent, token or bot is recorded
  (`logActivity`); web app reads are not. A failure is kept in Connector's
  own words (the `SourceError`'s diagnostic), never what the app said.

## Semantic search

Optional (`QDRANT_URL`, `EMBEDDINGS_*`; `apps/server/src/semantic/`):
the index is searched by meaning as well as by words, so a German question
finds an English page and a question in other words finds the passage
that answers it. Every source whose items are in the index gets it; live
sources (Handbook, CRM) keep their own search.

- **Passages** (`passages.ts`): an item's summary and text in pieces of
  whole paragraphs, up to 1,200 characters, at most 200; each is embedded
  with the item's title (at most its first 200 characters) in front.
- **Qdrant** (`qdrant.ts`): one collection per model
  (`connector_<model>_<hash>`, cosine). A point is one passage: its vector
  and, as payload, `item_id`, `source_id`, `passage` and the item's
  `visibility` and `groups`; never text. Point IDs follow from item and
  passage, so writing an item again replaces its points.
- **Sync** (`sync.ts`, the worker, every minute): PostgreSQL decides what
  is due. An item is due while `vectors_updated_at` differs from
  `updated_at` (every delivery sets `updated_at`); one sent again
  unchanged (same passages, visibility and model, `vectors_hash`) is
  marked done without embedding. A trigger notes every removed item in
  `vector_removals`, in the same transaction, however it goes (a delivery,
  a Notion sync, a removed source); the sync deletes their points, then
  the rows. An item is marked done only after Qdrant has its points (and
  only if it did not change meanwhile), so a restart or a failing service
  leaves the rest due; the hash is cleared before Qdrant changes and set
  again with the mark. A run stops after 10 minutes; the next goes on.
- **Starting over:** the collection is trusted only while the `semantic`
  setting names it and Qdrant has it. A new model, or Qdrant without the
  collection, marks every item due, then makes a new one. While semantic
  search is off, the removals wait for 30 days, so turning it on again
  goes on where it stopped; after that, the collection is forgotten.
- **Search** (`search.ts`, `index-store.ts`): the query is embedded and
  Qdrant asked within half of `SOURCE_TIMEOUT_SECONDS` (5 seconds at
  most), so full-text results never wait past the source's deadline; a
  quoted phrase or a left-out word skips it. Qdrant returns the nearest items of the source,
  each once by its nearest passage (`query/groups` by `item_id`), filtered
  by `source_id` and the caller's visibility keys (items for everyone, or
  for any of a person's keys, or for all of a bot's audience keys). Every
  item is then checked in PostgreSQL like a full-text result (visibility,
  the source's `scope`) and must be embedded as it is now
  (`vectors_updated_at` = `updated_at`); its snippet is the passage that
  matched.
  `fuse` merges both lists: precise full-text results (the exact
  reference, or every word) first, in their order; the rest by reciprocal
  rank fusion (k = 60). Measured on the IT Knowledge Base, precise hits
  that semantic neighbours pushed down were the cost of plain fusion. A
  result found both ways shows the matching words, and keeps the whole
  passage (`Hit.passage`): the knowledge API builds a bot's excerpt of a
  long item around both (`excerptFor`). Measured with the Support Agent's
  own queries on the IT Knowledge Base, the answer's text then reached the
  model in 131 of 143 questions instead of 124.
- **Failures:** when Qdrant or the embedding service fails, search goes on
  by words alone and the sync tries again; a warning is logged at most
  every 10 minutes per task, and one line when it works again. Search
  words and texts are never logged.

## Webhooks

`sources/webhooks.ts`: `POST /hooks/<slug>` checks the HMAC-SHA256 of
`<timestamp>.<raw body>` against the source's webhook secret in constant
time, refuses timestamps more than 300 seconds off, then validates the
payload with zod. Logbook `entry.changed`, Library `note.changed` and IT
Knowledge Base `page.changed` replace the item (`upsertItem`),
`note.removed` deletes it, and the IT Knowledge Base's `export.completed`
deletes the pages it no longer lists (`removeItemsExcept`). Deliveries are
idempotent; the source's status shows the last delivery or the last
refused one (`recordDelivery`, source health).

## Notion's sync

`sources/notion-sync.ts`: the worker's job runs every minute and syncs the
enabled Notion sources with a secret that are due (`syncDue`: never read in
full, changed since the last complete read, or read `NOTION_SYNC_MINUTES`
ago; a failed sync waits as long), the one whose last sync began longest
ago first, each read from the database just before its sync, one after
another, so they share Notion's limit (about three requests a second per
integration). A sync (`syncNotion`, through `administerSource` with the
`sync` budget):

1. reads the named databases' tables, and with `allShared` those Notion's
   search finds; without any table it removes only what Notion says is
   gone, and stops;
2. lists every page of each table, the newest first by creation, so an
   edit during the listing does not move a page past the cursor (100 a
   request); with more than 10,000 pages it keeps the 10,000 edited last
   of all tables (listing at most 30,000), and the others go;
3. removes items Notion no longer has: pages not listed in a database
   listed in full, and the pages and tables of databases Notion says are
   gone, that the settings no longer name or that are no longer shared. A
   database that failed keeps its pages; a shared table that Notion's
   search left out goes only when Notion says it is gone;
4. reads the Markdown of each page that is new, edited, moved, without its
   content, or listed within two minutes of its edit (Notion's edit times
   are to the minute), the last edited first, and stores it
   (`upsertItem`, without NUL characters). A page whose Markdown fails is
   stored with its properties (`unread`) and read again last at the next
   sync; it fails the source only the first time.

Requests go one after another, half a second apart, each with its own 30
seconds; one that Notion limited (HTTP 429) or that failed on the way is
tried again after 2 and 10 seconds. After 10 minutes a sync stops reading
pages and the next run goes on. The source's status says what it read, or
how far it got (`recordSync`); `last_delivery_at` holds the start of the
last complete sync, so a change to the settings during a sync counts as
after it.

## Source health

`sources/health.ts` records and judges how every source is doing. It
records the checks of live sources (`checkSource` for the admin's button,
`checkLiveSources` for the worker; both ask the app through
`administerSource`), the deliveries and refused deliveries of webhook
sources (`recordDelivery`) and the syncs of Notion sources (`recordSync`),
each stamped with the database's time so the setup guide compares one
clock. Judging reads only the database, never the
apps, including agents' and bots' reads of a source from the activity log:
the last 24 hours, since the source with that slug was created, proposals
left out.

One judgment gives every source a state (off, setup, failing, waiting,
unchecked, ok, the first that applies). A source whose latest read failed
stays failing until a read works again, whatever a check says. Two readers
get it:

- **The status page** (`sourcesHealth`): the state with the problem that
  needs an admin, and whether the worker still checks.
- **The home page and `list_sources`** (`sourceStateJudge`, through
  `GET /sources`): the same state of the sources the caller may use,
  without the problems.

## Linked accounts

`sources/links.ts` is an OAuth 2.1 client: discovery (RFC 9728, RFC 8414),
dynamic client registration once per source, authorization code with PKCE
and `resource`, the `iss` check (RFC 9207), refresh before expiry under a
row lock and within the request's time budget (a refresh token works once,
and Handbook ends the whole grant on reuse), removal of the link when the
source refuses the refresh token, and revocation on unlink. Its requests go
through `sourceFetch` like every other call to an app. Proposals (`sources/handbook.ts`,
`proposeHandbookChange`) create a change set, apply the edits or the new
page, and submit it.

## Directory

- **People** (`people/lifecycle.ts`): every change to a person's
  lifecycle, whoever makes it: blocking (`setBlocked`; the directory's
  through `setDirectoryActive`, which writes the audit log), address
  changes (`changeEmail`: admin rights from `ADMIN_EMAILS` stay with the
  address), `ADMIN_EMAILS` at sign-in and removal (`removePerson`).
- **Sign-in** (`auth/sign-in.ts`): stores the groups of every sign-in
  (claim or Keycloak Admin API) and checks `ACCESS_GROUPS`.
- **Keycloak sync** (`directory/sync.ts`): all users and groups of the
  realm into `users`, `groups` and `group_members` in one transaction under
  an advisory lock; `setDirectoryActive` blocks and unblocks.
- **SCIM** (`scim/`): the RFC 7644 subset identity systems use, with a SCIM
  token; `active` maps to `setDirectoryActive`, delete to `removePerson`.

## Agents

### OAuth server

`oauth/`: protected resource and authorization server metadata, dynamic
client registration and client ID metadata documents (fetched with SSRF
protection), authorization code with PKCE (S256) and `resource`, a consent
screen in the web app (`/oauth/consent`), rotating refresh tokens with
reuse detection, revocation, rate limits per client address.

### MCP server

`mcp/`: stateless Streamable HTTP; a new server per POST, JSON answers.
Bearer tokens only (personal tokens, OAuth access tokens, service tokens);
without one, 401 with the protected resource metadata. Tools
(`mcp/tools.ts`) call the REST API in-process with the caller's
`Authorization` header (`mcp/client.ts`), so access rules exist once.

## REST API

Under `/api/v1`, JSON, contracts in `packages/shared/src/api/`:

- Everyone: `GET /me`, `GET /sources`, `GET /search`, `GET /items/<id>`,
  `POST /context`, `GET /recent`, `GET /people`, `POST /proposals`,
  `POST /knowledge/search`, tokens, connected apps, `GET|POST|DELETE
/links…`.
- Admins: `/admin/sources…` (with `/check` and `/webhook-secret`),
  `/admin/people…`, `/admin/groups…`, `/admin/directory` (and `/sync`),
  `/admin/service-tokens…`, `/admin/scim-tokens…`, `/admin/audit`,
  `/admin/activity`, `/admin/status`.
- People in the web app only (no tokens or agents): `GET /about`, the
  version that runs (`APP_VERSION`, the commit of the image).

Errors are `{ error: { code, message, fields? } }`. Browser requests that
change something need the app's origin; bearer requests are exempt.

## Web app

`apps/web`: Vite, React 19, TanStack Router and Query, Tailwind CSS 4.
`src/components/ui/` holds the theme with ProjectTogether's colors
(`styles.css`), the shadcn/ui components, the app frame, the page layout,
the page states, the sign-in page, the confirm dialog, the copy button, the
secret input and the pager; `src/components/brand.tsx` the app icon and
ProjectTogether's logo. `components/layout/app-layout.tsx` fills the frame
(`AppFrame`): the navigation of `app/navigation.ts`, its breadcrumbs
(`breadcrumbsFor`), and the search through `GET /search` (`findItems`;
results open in their app). Modules under `src/modules/<area>`: home,
search, context, people, connect, settings (with the version that runs, in
**About**), admin (status and setup guides, sources, people, directory,
service tokens, activity, audit), OAuth consent.
