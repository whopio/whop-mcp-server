# Whop MCP Server

<img src="assets/logo.png" alt="Whop" width="96" />

The official public source for Whop's hosted Model Context Protocol (MCP)
server. This implementation powers the remote endpoint at
[`https://mcp.whop.com/mcp`](https://mcp.whop.com/mcp) and the Whop plugin for
Cursor.

The hosted implementation uses browser-based OAuth so a
Whop API key never needs to be copied into an MCP client configuration.

> This repository is separate from the local,
> API-key-based [`@whop/mcp`](https://www.npmjs.com/package/@whop/mcp)
> package. Existing users of that package are unaffected by the hosted server.

## Connect from Cursor

When the Whop listing is live, install it from the Cursor Marketplace. For
development or pre-publication testing, add the following to your Cursor MCP
configuration:

```json
{
  "mcpServers": {
    "whop": {
      "type": "http",
      "url": "https://mcp.whop.com/mcp"
    }
  }
}
```

Do not add an API key, bearer token, or custom authorization header. On first
use, the MCP client discovers the server's OAuth metadata and opens Whop in the
browser for sign-in and authorization. Credentials are kept server-side rather
than placed in the client configuration or exposed to the model.

## Tools

The hosted endpoint lists about 95 Whop operations as their own tools, picked
for the jobs creators ask an agent to do: payments, memberships, products,
prices, checkout links, support chats, and courses. Every other operation your
connection can use is reached through four tools:

- `search_operations` takes a task in plain words, such as "create a promo
  code", and returns matching operations. The top three include their full
  input schema.
- `describe_operation` returns one operation's description, input schema, and
  safety hints.
- `call_read_operation` runs a read-only operation.
- `call_write_operation` runs an operation that creates, changes, or deletes
  something. It carries `destructiveHint`, so hosts ask before running it.

Unlisted operations can also be called directly by name. Some listed tools
leave optional inputs out of their listed schema to keep the listing small;
`describe_operation` shows them, and the server accepts and validates them.

The core list and those schema trims live in
`packages/server/metadata/operation-overrides.yml`. A test keeps the hosted
`tools/list` response under 260 KB for every permission profile. The local
stdio adapter lists every operation.

The `/chatgpt/mcp` route lists only the operations in
`packages/server/src/policy/chatgpt-tools.json` (each under its verb name with
the description given there), plus `search`, `fetch`, `get_connection_status`,
`search_docs`, `get_company_formation_link`, and `upload_file` when file creation
is permitted. It has none of the four
operation tools above and no `docs_query` or feedback tools, and registry tool
names are not callable on it. It does not accept or return tax identifiers,
dates of birth, or card expiry dates. It does not charge a saved card for a
domain, move a domain in or out, or change automatic refund settings, and it
leaves API key tokens, client secrets, app secrets, domain transfer codes,
payout security answers, and company formation documents and signing links out
of results.

### File uploads

On `/mcp`, clients with HTTP access can call `create_file` and PUT the bytes
to the signed URL using the returned headers. For multipart uploads, call
`complete_file` with the part numbers and ETags. Use `describe_operation` for
the full schema if an operation is missing from the compact listing.

On `/chatgpt/mcp`, use `upload_file` for a file ChatGPT can share with the app.
ChatGPT supplies the [file parameter](https://developers.openai.com/plugins/reference#file-apis).
Whop accepts up to 50 MiB per file through this tool when ChatGPT supplies
a download URL. The server streams larger uploads in 5 MiB parts and computes
the checksum as it goes.

Provide `filename` with an extension if ChatGPT omits the name. The result
includes the Whop file ID and the SHA-256 checksum of the original bytes.

Check `get_file` with that ID until the upload is ready before attaching it.
For a website, upload the compiled ZIP and optional source ZIP separately.
Use the compiled ZIP's checksum when registering the build. Uploading a ZIP
doesn't compile, register or publish it.

### Tool names

Tools are named verb first, after what they do: `list_payments`,
`get_ad_campaign`, `submit_app_product_for_review`. Each name comes from the
operation's OpenAPI operationId (`listPayments`), with `retrieve` read as
`get` and every list plural. Where that reads badly, a `verbName` in
`operation-overrides.yml` sets the name.

Every operation also keeps its registry name, such as `payments_list`, which
matches the public CLI's `whop payments list` and is what Whop AI, audit
events and API attribution use. `/mcp`, `/claude/mcp` and `/muse/mcp` accept
both names, in a direct call and in `describe_operation` and the
`call_*_operation` tools. `/muse/mcp` lists the registry names, because Muse
approved its tools under them; `/mcp` and `/claude/mcp` list the verb names,
and their descriptions, instructions, guides and errors name tools the same
way. `/chatgpt/mcp` and `/gemini/mcp/v1` accept only the verb names they list. The generator fails if a verb name matches
another operation's registry name. Each audit event's `calledAs`
(`registry_name` or `verb_name`) records which name the client used, so the
registry names can stop being accepted once nothing calls them.

## Access and safety

### Full-admin scope

The hosted endpoint currently requests the MCP `admin` scope. That is the full
administrative permission profile for the reviewed Whop MCP surface, not a
read-only or per-tool grant. It can act on resources your Whop user is allowed
to access across every business the user manages; grants are not bound to one
business. Only connect MCP clients you trust, inspect requested actions, and
disconnect access when it is no longer needed.

### Approval and retries

Every tool call executes when it is made. Approval belongs to the MCP host:
financial, credential, and destructive tools carry `destructiveHint`, which
hosts use to ask the user before running them.

Write tools accept an `idempotency_key`, which the server sends to the Whop
API as the `Idempotency-Key` header. Reuse the same key when retrying a call
whose outcome is unclear; the API replays the completed response instead of
executing twice.

### Intent attribution

Every API-backed operation tool requires two attribution fields:

- `intent` is the original user request that led to the tool call. Clients
  should copy it verbatim when available.
- `intent_id` is a UUID generated once per user message and reused for every
  operation tool call made to fulfill that message. It distinguishes separate
  turns that happen to contain the same request text.

These fields are removed before operation validation and are never sent as
Whop API arguments. A bounded copy is attached to the downstream request so
Whop can analyze API request intent. The MCP protocol does not expose the host
conversation, so both values are client-supplied attribution rather than
server-verified chat history. ChatGPT's fixed-schema `search` and `fetch`
compatibility tools, `search_operations`, `describe_operation`, and the local
`connection_status` diagnostic do not use these fields. `call_read_operation`
and `call_write_operation` take them at the top level, beside the operation
`name` and its `arguments`. The `/chatgpt/mcp`, `/muse/mcp`, and
`/gemini/mcp/v1` routes do not collect them on any tool.

### Feedback and unanswered questions

The hosted server exposes two tools for sending observations to Whop for
internal review:

- `report_feedback` records a concrete problem, documentation gap, or confusing
  behavior. Optional fields capture task impact (`blocked`, `degraded`, or
  `cosmetic`) and a workaround.
- `ask_question` records a question the available tools and documentation could
  not answer. It returns a receipt, not an answer; no response will arrive later
  in the session.

Both require `content` and optionally accept `intention`, `tool`, and
`modelType`. They do not require `intent` or `intent_id`. Submissions include
the authenticated identity and available client attribution and are written to
Whop's ClickHouse analytics events for internal review. Ingestion is asynchronous.
They are not support tickets or a private
journal. Remove credentials, personal data, and payment details before sending.
These tools are available only when the host configures a feedback sink.

### Documentation search

Two read-only tools let an agent search and read the Whop documentation over
the same connection:

- `docs_search` takes a plain-language `query`, and optionally a docs
  `version`, and returns matching excerpts with page paths and links. Each
  excerpt is capped at 2,000 characters and names the `docs_query` command
  that reads its full page.
- `docs_query` runs a read-only, shell-style `command` such as `tree`, `rg`, or
  `head` against a virtual filesystem holding only the documentation pages. Use
  it to read a page that `docs_search` returned.

Both read the public documentation and send no Whop credentials. They are available on every surface and permission
profile, except that `/chatgpt/mcp` serves the search tool alone. The stdio adapter enables them by default; the hosted adapter enables
them with `docs: true`. A rate-limited docs lookup is returned as
`rate_limited` (status 429) and its `Retry-After` hint.

## Repository layout

| Path | Purpose |
| --- | --- |
| `packages/server` | OpenAPI-derived operation registry, policy enforcement, MCP runtime, and transport adapters |
| `apps/worker` | Hosted OAuth and Streamable HTTP endpoint deployed at `mcp.whop.com` |
| `.cursor-plugin/plugin.json` | Cursor Marketplace plugin manifest |
| `mcp.json` | Public remote MCP configuration consumed by Cursor |

## Development

Prerequisites:

- Node.js 22 or newer
- pnpm 10 or newer (the repository pins pnpm 10.23.0)

Install dependencies and run the complete local verification suite:

```bash
corepack enable
pnpm install
pnpm check
```

The root commands run across both workspaces:

```bash
pnpm build        # generate and build the server package
pnpm check-types  # build, then type-check both workspaces
pnpm lint
pnpm test
pnpm format
```

To start the hosted adapter locally after installing dependencies:

```bash
pnpm build
pnpm --filter @whop/mcp-worker dev
```

Local development secrets belong in `apps/worker/.dev.vars`, which is ignored
by Git. Never commit API keys, OAuth client secrets, access tokens, or populated
environment files.

The public Worker configuration is intentionally limited to local development.
Whop's production routes, Cloudflare account and namespace identifiers,
deployment credentials, and infrastructure automation are operated separately
and are not stored here. The OAuth client ID remains public because OAuth
authorization requests expose it by design.

## Contributing

This repository is an automatically generated mirror of the source deployed by
Whop. Direct source changes here will be overwritten by the next production
sync. Use GitHub Issues for reproducible bugs and feature requests; the Whop
team will land changes in the canonical source before publishing them here.

Use the repository's Security tab for vulnerability reports so sensitive
details are not posted publicly.

## Terms, privacy, and license

Use of the hosted service is subject to Whop's
[Terms of Service](https://whop.com/tos/) and
[Privacy Policy](https://whop.com/privacy).

The source code in this repository is licensed under the
[Apache License 2.0](LICENSE).
