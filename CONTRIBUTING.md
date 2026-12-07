# Contributing to pkic.org

The [README](README.md) covers content authoring and local content previews. This
guide covers backend development, validation, builds, and deployment.

## Validation

Run focused tests, typechecks, and targeted lint/format checks locally. The
complete validation gate runs in CI for code and configuration changes:

```bash
pnpm run check
```

Routine browser CI (`pnpm run test:e2e`) covers ongoing user flows. The static
publication audit (`pnpm run test:e2e:astro`) is opt-in: it builds synthetic public
data and checks populated layouts, light and dark artwork, and historical
conference display exports. Run it for public-site migrations or relevant
publication changes, rather than adding those temporary-page and detailed
geometry checks to every CI run. The catalog-wide contrast audit
(`pnpm run test:e2e:contrast`) is also opt-in. Wait for the rendered state or
resource being tested; do not add fixed sleeps.

Worker integration tests use two disjoint projects. `d1` imports real services
and mounted routers, applies real migrations per file, and uses an empty asset
directory. It never builds or serves a static publication. Run it independently
with `pnpm run test:worker --project d1` (optionally `--shard=1/4`).
`worker-fetch` retains the real Worker entry point and synthetic publication;
its pool builds that publication only when matching tests are selected. The
scanner benchmark also uses the D1 setup. Runtime and database isolation remain
per file; shards never share mutable storage.

The publication fixture uses its own temporary directory under
`PKIC_BUILD_TMPDIR` (else `TMPDIR`), with a copy-on-write clone of the shared
Astro derivative cache. Only completed publications with identical fixture
inputs are reused by the existing local cache. Browser and Worker-fetch runners restore the same content-addressed compiler
derivatives, including the integrity seal required to retain native image
transforms; D1 runners restore none. Browser fixtures have different
inputs and are prepared separately; neither their database nor their HTML is
substituted for the Worker fixture.

Application CI runs static and Node checks first. Once they pass, frontend/tooling
checks, critical browser journeys, four D1 shards, and the real-publication
Worker project run on independent runners. The existing required application
check aggregates all results and fails on failed, canceled, or skipped required
jobs. Each Worker runner uploads `worker-profile-*` timing diagnostics. Compare
successful runs at the same revision, runner size, inventory, and cold/warm
cache conditions before claiming a speedup; include runner minutes and shard
imbalance, not just elapsed time. The four-shard trial preserves every
test and uses Vitest's built-in sharding; profile evidence should guide any
subsequent duration balancing.

| Behavior                          | Owning validation layer  | Unique protection retained                           |
| --------------------------------- | ------------------------ | ---------------------------------------------------- |
| Pure schemas and policy           | Node                     | Contract and policy permutations                     |
| UI state and request/error wiring | Frontend components      | Rendered states and transport contracts              |
| Tooling and publication lifecycle | Node tooling             | Build failure, cleanup, cache and compiler behavior  |
| SQL, authorization and atomicity  | D1 integration           | Real migrations, mounted routes and isolated storage |
| Public assets and Worker fetch    | Worker-fetch integration | Real publication and Worker routing                  |
| Critical user journeys            | Browser                  | Authentication, navigation and browser behavior      |

No assertions are removed or moved between layers by this CI split. Complete
validation remains required; changed-test selection is advisory. Cloudflare
Workers Builds commands are account configuration, not established by these
scripts. Inspect actual build/deploy logs before removing duplicated validation.
A passing PR merge check does not validate a different production SHA; preserve
existing deployment gates until the exact deployed candidate is verified.

Use focused tests while iterating. `pnpm test:changed` runs the tests related
to uncommitted changes in every suite (`--since <ref>` compares with a branch
instead). The selection follows imports, so it is advisory: Worker routes and
migrations are not always visible through them, and a change to `package.json`
or a Vite or Vitest config runs every test.

The optional pre-commit hook checks formatting and lint on staged files in a few
seconds and runs no tests. Enable it once per clone with
`git config core.hooksPath .githooks`.

The component gallery renders the design-system primitives and every pattern
catalog entry (`.agents/skills/pkic-ui/patterns.md`) with fixture data, served
by Vite alone in a second. `pnpm gallery` serves it on port 8796 (`?only=<id>`
shows one entry); `pnpm gallery:shot <id> [--phone] [--dark]` writes a
screenshot of one entry, with its popup open, to `.gallery-shots/`. The same
page is also served by the site at `/design/`.

For repeatable timing profiles, set
`PKIC_TEST_PROFILE_PATH` to a path outside the repository. The report records
test, import, environment, and setup durations without disabling test isolation:

```bash
PKIC_TEST_PROFILE_PATH=/path/outside/repository/worker.json pnpm run test:worker
pnpm exec vitest run --config vitest.config.ts --configLoader runner tests/d1-public-flow-profile.test.ts
```

The public-flow test emits `D1_FLOW_PROFILE` JSON containing SQL templates,
session constraints, round-trip counts, and `EXPLAIN QUERY PLAN` results against
synthetic fixtures. It checks directory/search batching, a single-round-trip
member profile/roster batch, and single-query image resolution, including
missing images and entity precedence. Durations are advisory; query-count and
plan regressions fail the test. Compare repeated runs under similar machine
load and keep profiles outside the repository.

Mounted Worker tests can enforce a complete-request D1 budget with
`callApi(env, path, init, { maxRoundTrips: 1 })`. The budget includes
middleware, authentication, resource reads, writes, and request-owned
`waitUntil` work through the instrumented D1 binding. A multi-statement batch
counts once; separate calls count individually, including parallel calls and
failures. Calls inside Durable Objects need their own instrumentation.
Failures identify the request and SQL templates without bound parameter values.

To audit existing tests without making every unfinished workflow fail, run
`PKIC_D1_BUDGET_MODE=warn pnpm run test:worker <test-file>`. Use `fail` instead
of `warn` to enforce a one-trip maximum for every `callApi` request in that run.
Explicit per-request budgets take precedence. Converted workflows should keep
a strict budget in their tests; avoid raising it to hide a regression.

Oxlint (`pnpm run lint`) and Oxfmt (`pnpm run format:check`) run as separate
gates so formatting is checked once. Oxlint's type-aware rules read the nearest
`tsconfig.json` of each file. The `tsconfig.json` in `assets/ts`, `assets/design`,
`tests/frontend`, `tests/tools`, `scripts`, and `site` only extends the project
that owns the directory, so every group is typed against its own compiler options.
The architecture rules live in `scripts/oxlint/pkic-rules.mjs` and are scoped in
`.oxlintrc.json`. The Worker suite has two projects that share bindings and migrations. `d1` tests
explicitly import their real service or router without eagerly loading the
entire application during setup. Tests using `SELF.fetch` belong in the
`workerFetchFiles` list in `vitest.config.ts`; the `worker-fetch` project runs
them against the real Worker entry point. An accidental `SELF.fetch` in `d1`
fails explicitly rather than returning a mock response.

Large WebAuthn and MCP dependency graphs are prebundled for tests using Vitest's
dependency optimizer. Node and Cloudflare built-ins remain external so workerd
provides their real implementations; application modules and storage remain
isolated per test file.

## D1 sessions and read replicas

The Worker opens one D1 session per invocation. Ordinary `GET` and `HEAD`
requests, including protected reads, use the signed caller's bookmark or
`first-unconstrained`. Authentication endpoints, capability-bearing requests,
state-changing requests, and opaque credentials without bookmark transport
start with `first-primary`. Scheduled and email invocations also start with
`first-primary`.

That constraint applies only to the first query. Subsequent reads can use a
replica that satisfies the session bookmark, while writes still go to the
primary. Read authorization uses a read-only check in the same batch as the
protected queries; mutations retain an atomic write guard. The owner explicitly
accepts replica lag in permission and session revocations for reads; see the
policy comments in `functions/_lib/db/session.ts` and
`functions/_lib/db/authorization-guard.ts`. Seconds of lag are expected, without
a fixed D1 guarantee. Bookmarks preserve sequential consistency, including
after login and saves, rather than immediate visibility of another actor's
revocation. Existing cookie credentials receive bookmark updates after writes,
not ordinary `GET`/`HEAD` responses, so a late read cannot overwrite a save's
bookmark. Newly issued credentials still receive their request's bookmark;
token response headers continue to carry read bookmarks. Explicitly public
member and sponsor directory, wall, display, and logo reads ignore incidental
login cookies and do not replace private bookmarks.

Enabling replicas in the dashboard is not sufficient: application reads must
use the [D1 Sessions API](https://developers.cloudflare.com/d1/best-practices/read-replication/).
Replica eligibility does not guarantee a particular serving region. Verify
remote query metadata (`served_by_region` and `served_by_primary`) after
deployment; local D1 tests cannot establish European placement or network
latency.

## Local backend data

`pnpm dev` migrates and seeds its own synthetic database. To seed a remote
target (admin and event data, forms, terms, and default email templates in D1
and R2), run `pnpm seed --preview` or `pnpm seed --production`; add
`--only <step>` to run one seeder.

For interactive development, use `pnpm dev` or its alias `pnpm dev:test` (see
the [README](README.md#test-the-portal-locally)). This is the default local
environment for everyone. It keeps a migrated and seeded synthetic database in
`.local-test/`, generates its own local secrets, and captures all email in a
local inbox; no local command delivers email. It shares its serving code with
`pnpm dev:rehearsal` below.

Both hot-reload by default: the Vite dev server runs the Worker from source
against the state directory, and a watching client build rewrites the portal
bundle with stable entry names and content-hashed dependencies, retaining old
files so open tabs keep a consistent build. Pass `--build` to serve the bundled
Worker and built site instead. Development and built behavior differ in these
ways:

- Public pages are prerendered once at startup in both modes; only `--build`
  uses optimized images and social images (unless `--fast`). Diagrams render in
  every mode, including hot reload and `--fast`, and reuse cached output. An
  uncached diagram starts the build-time browser renderer.
- The portal bundle is unminified with inline source maps and no bundle budget
  or subresource integrity; `--build` produces the hashed, budgeted release.
- The Worker runs through Vite's module runner instead of the bundled output, so
  bundling problems show only with `--build` or `pnpm run build`.

Run `--build` before a push or release, not for UI iteration.

For an isolated disposable database with SendGrid delivery captured by a local
interceptor, use:

```bash
pnpm run dev:intercepted
```

The intercepted server prints its capture URL and never sends messages to an
external mailbox. Playwright starts this same isolated server automatically; do
not start it manually before `pnpm run test:e2e` unless the test run sets
`REUSE_SERVER`.

If templates are missing or you want to reseed template versions only, run:

```bash
pnpm run seed:templates:local
```

## Rehearse against a database backup

`pnpm dev:rehearsal` is opt-in and only for operators who are authorized to hold
a production database backup. Everyone else uses `pnpm dev:test`. The rehearsal
imports the backup into a new local directory, applies this branch's migrations
to it locally, and serves it with the same hot reload and captured inbox as
`pnpm dev:test`, so you can check a migration and the portal against real data
before anything reaches preview or production. Nothing it runs touches a remote
database, and no email leaves the computer.

The backup is a D1 SQL export, such as the file `pnpm backup production`
writes to `backups/d1/`. It holds the database only: R2 uploads such as logos
and portraits are not copied, and the published pages show those images as
missing. Keep the state directory outside the repository (`backups/` is ignored
by Git), and delete the backup and the state directory when the rehearsal is
finished.

One command prepares and serves a fresh rehearsal. It exports the latest
production backup (read-only), imports it into a new state directory, applies
this branch's migrations, and serves it. With `--plans`, it then applies each
reviewed agenda migration plan (`<event>/plan.json`, kept outside the
repository) in directory-name order, authenticated by `PKIC_AGENDA_IMPORT_TOKEN`.
Public pages are published before the plans run, so restart with `start` to see
migrated agendas on them.

```bash
PKIC_AGENDA_IMPORT_TOKEN=… pnpm dev:rehearsal refresh --state ../rehearsal-<date> [--plans ../agenda-migration-plans]
```

The individual steps are available on their own:

```bash
# Import the backup once into a new directory; no migrations or seeders run.
pnpm dev:rehearsal init --state ../rehearsal --dump backups/d1/production-<timestamp>.sql
# Apply this branch's pending migrations to the imported database.
pnpm dev:rehearsal migrate --state ../rehearsal
# Optionally run one SQL file against it, such as a data repair under review.
pnpm dev:rehearsal apply --state ../rehearsal --sql repair.sql
# Serve with hot reload; add --build [--fast] to serve the built release instead.
pnpm dev:rehearsal start --state ../rehearsal [--build [--fast]] [--port 8788] [--inbox-port 8799] [--host 127.0.0.1]
```

To access the site and captured email inbox from another device, bind both to
an IP address assigned to the host (the default is `127.0.0.1`):

```bash
pnpm dev:rehearsal start --state ../pkic-rehearsal --port 8788 --host 192.168.1.10
```

Open `http://192.168.1.10:8788/portal/` and `http://192.168.1.10:8799/`.
`--inbox-port` changes the inbox port. Generated sign-in links use the selected
host; `--base-url <origin>` overrides the application's public origin when needed.
Pass IPv6 addresses without brackets; printed URLs include the required brackets.
Wildcard hosts (`0.0.0.0` or `::`) bind all interfaces and need `--base-url` set to
a reachable address for remote sign-in links. Only expose a rehearsal containing
private data on a trusted network. Passkeys require a secure browser context;
use the email sign-in link when accessing a LAN IP over HTTP.

`start` prints the portal and captured inbox URLs; sign in with a link from the
inbox. It never migrates the database, so run `migrate` first when the branch
adds migrations. `init` refuses an existing directory: import every backup into
a new one.

## Email-domain lists

Free and ISP mail, disposable mail, and the Public Suffix List are vendored in
`functions/_lib/email-domains/generated/` from open-source lists (free mail:
`Kikobeats/free-email-domains`, MIT; disposable mail:
`disposable-email-domains/disposable-email-domains`, CC0-1.0; Public Suffix
List: `publicsuffix/list`, MPL-2.0). `provenance.json` records each source's
commit, counts and license. The Worker never fetches them and the browser never
bundles them; it asks `GET /api/v1/email/domains/:domain`.

To move them forward, run the refresh and review the diff like code:

```bash
pnpm run refresh:email-domains
```

Correct a provider the lists miss, or an organization they list by mistake, in
`functions/_lib/email-domains/overrides.ts`. Migration 0038 embeds the free and
disposable set; until it is applied, regenerate its `affiliation_free_email_domains`
inserts when the lists change (the organization-domain migration test shows the
expected text). An applied migration stays as it is.

## Build and deployment

The Cloudflare Worker uses Vite with `@cloudflare/vite-plugin`. The build
(`scripts/build-site.mjs`) prepares the public shell, bundles the native
TypeScript Worker and interactive application with Vite, renders the Astro
publication and its Pagefind index, generates the OpenAPI document, and
assembles one static release with the deployable Wrangler output config in
`dist`.

```bash
pnpm run build
pnpm run build:preview
pnpm run build:production
```

Merges to `main` deploy to production on `pkic.org`. A GitHub workflow
fast-forwards the protected `stable` branch to the same commit. Cloudflare
builds it as a [Workers Preview](https://developers.cloudflare.com/workers/previews/)
of `pkic-org` using its Preview build settings. The entry point
`https://preview.pkic.org` redirects to `https://stable.preview.pkic.org`.
Other branches and pull requests get their own
`https://<branch>.preview.pkic.org` URLs. Existing
`https://<branch>-pkic-org.pkic.workers.dev` URLs also work.

All Previews use the resources declared in `env.production.previews` in
[wrangler.jsonc](wrangler.jsonc), including the shared `pkic-db-preview`
database, isolated from production. Each Preview has its own Durable Object
storage. The preview R2 buckets and OAuth KV namespace are shared among
Previews. Deployments never apply migrations. Use `pnpm migrate preview`,
`pnpm seed --preview`, and `pnpm backup preview` for the shared database.
Use synthetic or purpose-created preview data. Keep production personal data,
credentials, secrets, and private uploads out of Preview resources.

An explicit preview build sets `APP_BASE_URL` and `WEBAUTHN_ORIGIN` from
`WORKERS_CI_BRANCH` or the local git branch and reads preview resources for
the static publication. The default Workers Builds command still builds for
production on `main` and for preview on other branches. Passkeys use
`preview.pkic.org` on custom domains and `pkic.workers.dev` on Workers URLs.
Enroll a passkey on the custom domain to sign in there with a passkey.

Workers Previews reuse their existing base secrets. To add or rotate a secret,
use `pnpm exec wrangler preview base-config secret put <NAME> --env production`
with its preview value. Cron Triggers and inbound
email are unavailable on them. Run outbox jobs from the portal scheduler
when a test needs them, after verifying the preview delivery configuration.

One-time setup for the stable URL

1. Install a GitHub App only on this repository with Contents and Workflows write
   access. Set its client ID as `STABLE_PREVIEW_APP_CLIENT_ID` and its private
   key as `STABLE_PREVIEW_APP_PRIVATE_KEY` in the `stable-preview-sync` GitHub
   Actions environment. Restrict that environment to the `main` branch.
2. Protect `stable` before merging the workflow. Restrict branch creation
   and updates to the mirror App in one ruleset. In a separate ruleset with
   no bypass, block non-fast-forward updates and deletion. The workflow
   creates `stable` on its first run.
3. Keep Preview builds enabled for `pkic-org` and include `stable` in any
   branch or path filters. Wrangler enables `*.preview.pkic.org` on the next
   production deployment. Verify DNS and HTTPS on the named and branch
   Preview URLs before enabling the entry-point redirect. If DNS resolves
   but TLS fails, enable Total TLS with Advanced Certificate Manager or
   provision another certificate that covers `*.preview.pkic.org`.
4. For the bare hostname, create a proxied DNS record if needed and a Single
   Redirect on the `pkic.org` zone matching `http.host eq "preview.pkic.org"`.
   Set the dynamic destination to
   `concat("https://stable.preview.pkic.org", http.request.uri.path)`, use 307,
   and preserve the query string. Keep the bare hostname disabled for
   production Worker traffic.
5. Preview builds add `X-Robots-Tag: noindex` to the generated `_headers` rule
   for all static assets. Set `X-Robots-Tag: noindex` in a zone response header
   rule for `preview.pkic.org` and its subdomains to cover Worker-generated
   responses. Cloudflare Access can restrict Preview URLs to designated users.

On the next normal merge, compare the GitHub `main` and `stable` commit SHAs
with the production and stable Preview commits in Workers Builds. Check the
entry URL after both deployments succeed.

Manual deployment requires an explicit request and confirmed target. Build and
deploy together because Vite selects the Wrangler environment at build time.

```bash
pnpm run deploy:preview
pnpm run deploy:production
```

### Client updates after deployment

The shared client loader compares each page's existing module fingerprints
(and offline inventory link) on return, hash navigation, import failure, and
every five minutes while visible. Checks omit credentials, query strings, and
hashes. Cacheable HTML reuses native ETag/304 revalidation. There is no additional
release manifest, build pass, package, or server-side release archive.

A changed release refreshes an idle tab in place, preserving its location.
Editing or submitting a form disables automatic refresh for that document's
lifetime, including after a save: draft ownership is not universally tracked.
Pending API writes and uncertain save outcomes also block refresh. Scanning,
live-session, studio, verification, open-dialog, and fullscreen surfaces are
excluded. A missing portal view keeps navigation available and offers **Reload
page**; save unfinished work before using it.

The browser records one bounded reload guard per tab. Unavailable storage,
offline checks, and unsuccessful responses leave the current application
running. This recovery starts with clients that have loaded this implementation;
already-open clients from earlier releases need their first ordinary refresh.
HTML uses the existing Cloudflare revalidation headers (private pages retain
no-store); hashed assets keep their long-lived immutable policy. Vite's
`vite:preloadError` event triggers recovery across public interactive pages and
the portal. No custom version cookie, version endpoint, cache-busting parameter,
cache purge, migration, secret, or build step is required. Embedded frames and
playing media also block automatic refresh.

This follows [Vite's production load-error handling](https://vite.dev/guide/build#load-error-handling)
and [Cloudflare's standard static-asset validators](https://developers.cloudflare.com/workers/static-assets/headers/).
Production recovery does not use Vite's development-only HMR hooks.

### MCP API coverage and client helpers

MCP discovers API operations by default from the canonical OpenAPI document
under `/api/v1/`, for GET, POST, PUT, PATCH, and DELETE. It calls the existing
HTTP router with the client's delegated credential. Route validation, live
permissions, group capabilities, and OAuth consent limits remain authoritative.
MCP metadata cannot replace API scope requirements. A transport exclusion uses
`x-pkic-mcp: { expose: false, reason: "..." }`; it does not replace authorization.

MCP also exposes one tool per API domain, such as `events`, `groups`, and `users`.
The catalog generates each tool's supported actions and immediate subdomains.
For example, `events({action: "list", query: {limit: 5}})` calls `GET /api/v1/events`.
Use `path` for a domain-relative resource, such as `/{eventSlug}/agenda`, with real
identifiers. Actions are HTTP aliases: `list`/`get` use GET, `create` POST,
`update` PATCH, `replace` PUT, and `delete` DELETE. The exact method/path must still
be exposed in the API catalog. These tools reuse the same request adapter,
permissions, validation, response limits, and OAuth checks as `request`.
Tool listing reads the compact index to generate descriptions; initialization
still loads no catalog or detailed contracts. Domain schemas contain no operation
request or response schemas; inspect a contract only when its inputs are unknown.

Call `request` directly when the API path and inputs are known. For example,
`{method: "GET", path: "/api/v1/events", query: {limit: 5}}` lists events in one
tool call. Discovery and inspection are optional. Use `discover_operations` for
unknown operations, filtered by text, method, or tag (five summaries by default).
Exact resource paths and shallow collections rank first; results contain only
method, path, and summary. Use `inspect_operation` for a selected operation's
canonical request contract when its inputs are unknown. Response inspection
selects one status code; full operation details are opt-in. `request` calls one API operation;
`execute` retains the single-operation safety check without loading any API
schema into execution. `batch_read` runs up to ten independent GET
requests, preserving order and individual results or failures. It does not retry,
write, create a transaction, or automatically fetch subsequent pages. Follow the
API's pagination contract explicitly. Batch results are limited to 2,000
characters per request; narrow API queries for larger results.

The build derives a compact discovery index and individual contract assets from
the canonical OpenAPI document. Production discovery loads only the index;
inspection loads one contract. Initialization loads neither. API execution
reads the index to check exposure, never contract schemas.
Local development can derive these artifacts lazily from the registered routes.
Only deployment schema metadata is cached; credentials and API results are not.
The JSON/text response adapter reads at most 2 MiB per call. Binary responses
require a binary-capable API client, and multipart uploads and browser interaction
are not provided by these helpers. Exposure documents an operation; it neither
grants access nor promises compatibility with every API media type.

MCP also advertises resource templates generated from exposed, read-only JSON
GET operations. `resources/templates/list` returns 20 templates per page; pass
`nextCursor` back as `cursor` to continue. Templates include the canonical path
and query parameter names without embedding request or response schemas.
For example, `resources/read` with `pkic://api/api/v1/events?limit=5` reads events.
Reads use the same API adapter, validation, permissions, OAuth scope limits, and
revocation checks as tools. Results are limited to 24,000 characters; narrow the
query rather than fetching every page automatically. Ordinary API responses are
unchanged. Clients must support MCP resources; template discovery does not imply
auto-selection by an AI model. Known URIs can be read without discovery, while
finding a nested template may require multiple discovery pages.

### MCP authorization lifetimes

Email-authenticated and existing unmarked sessions retain the current staff
inactivity deadline for MCP authorization. A successful, user-verified passkey
sign-in can authorize longer access, capped by the sixteen-hour staff-session
lifetime. Registering a passkey alone does not qualify.

`MCP_OAUTH_PASSKEY_AUTHORIZATION_TTL_SECONDS` limits longer access from the
original passkey sign-in time (default `28800`); `0` disables longer grants.
Session renewal, acting-identity changes, and OAuth refresh never advance that
time or widen approved permissions. Both access and refresh check the live
session, current permissions, and the authenticating passkey's ownership and
revocation. Existing sessions need a new passkey sign-in to qualify; no D1
migration is required.

### System role permission defaults

System role IDs and names identify product responsibilities and remain immutable;
permission bundles are editable by authorized operators. An assignment keeps its
scope and responsibilities (such as group leadership) when the bundle changes.
Effective access remains the union of current role assignments and direct grants.

Future migrations must preserve operator-managed bundles. Seed a complete default
bundle only when creating a new role. Adding a default permission to an existing
system role requires an explicit rollout decision: add it only where the current
bundle still matches the documented prior default, or require an audited operator
change. Do not regenerate existing bundles, restore removed permissions with
unconditional inserts, or treat a new permission as automatically granted. Document
the prior/default comparison and the affected roles in that migration's review.
Advance the role's timestamp revision whenever a migration changes its bundle so
concurrent operator edits retain their compare-and-set protection.
Applied migrations remain immutable; these rules govern future schema/reference
data work rather than rewriting existing migration history.

## Transactional email provider pilot

SendGrid is the default. To enable the Cloudflare pilot in an environment:

1. Apply migration 0058 through the normal migration workflow. Verify the Cloudflare
   sending domain and sender addresses. Disable Email preview on domains that send
   sign-in or verification links.
2. The production Worker declares the `TRANSACTIONAL_EMAIL` binding and consumes
   `pkic-org-email-events` for `pkic.org`. Before deploying, verify that
   `noreply@pkic.org` can send through Cloudflare Email Sending. Create the queue if
   it is missing, then subscribe it to delivered, deferred, bounced, failed,
   rejected, and complained Email Sending events for `pkic.org`. Wrangler
   attaches the Worker as the consumer on deployment. Keep Drop suppressed
   recipients off so Cloudflare reports suppressed addresses.

   Use a separate Worker, verified sending domain, and queue for live tests.
   Declare that Worker's binding and consumer, and restrict
   `CLOUDFLARE_EMAIL_EVENT_DOMAINS` to its sending domain. Workers Previews cannot
   consume queues. Complaints and confirmed invalid addresses from configured
   domains suppress the address even when the provider ID cannot be matched.
3. Set `CLOUDFLARE_EMAIL_PILOT_RECIPIENTS` to comma-separated pilot addresses
   as a Worker secret. Use `SENDGRID_EMAIL_PREFERRED_RECIPIENTS` to prefer
   SendGrid for specific addresses if the default changes. The production
   configuration enables Cloudflare for manual retries and pilot recipients.
   Set `CLOUDFLARE_EMAIL_ENABLED=true` on a test Worker after its queue is ready.
4. To enable fallback from SendGrid after a confirmed submission rejection,
   set `CLOUDFLARE_EMAIL_FALLBACK_ENABLED=true`. To change the first provider for
   all transactional email, set `TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER=cloudflare`.
   Turning off `CLOUDFLARE_EMAIL_ENABLED` returns sends to SendGrid. Keep the queue
   active so delivery events for already submitted messages can finish processing.
5. If SendGrid uses a promotional unsubscribe group, set its numeric ID in
   `SENDGRID_PROMOTIONAL_GROUP_ID`. Group opt-outs apply to promotional sends
   using that group. Global opt-outs, complaints, and confirmed invalid addresses
   apply to both message types.

Use **Retry selected** in the email outbox to choose a provider for a manual
retry. Cloudflare retries skip promotional messages, and all retries honor
delivery suppressions. The outbox holds Cloudflare messages with unknown delivery
and skips them during manual retries. Check Cloudflare Email Sending activity using
the provider message ID, when present, or the sending domain, recipient, and attempt
time. A matching delivery event can update a row with a provider message ID.
When the provider confirms rejection, use the originating action to issue a fresh
message and retain the original outbox ID in the support record. An inconclusive
lookup leaves the original message on hold.

Compare `EMAIL_PROVIDER_SUBMISSION` latency, `EMAIL_OUTBOX_DRAIN` duration and
processed count, `EMAIL_PROVIDER_DELIVERY_EVENT` outcomes, and
`EMAIL_POLICY_SKIPPED` counts in Workers Logs. Use comparable batches and report
submissions, receiving-server deliveries, and skipped recipients separately.
