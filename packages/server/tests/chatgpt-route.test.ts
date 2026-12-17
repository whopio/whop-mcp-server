import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import {
	CHATGPT_ADDITIVE_WRITES,
	CHATGPT_FLAGGED_KEEP,
	CHATGPT_OPEN_WORLD_OPERATIONS,
	CHATGPT_OPEN_WORLD_TAGS,
	CHATGPT_SERVER,
	CHATGPT_TOOLS,
} from "../src/policy/chatgpt.ts";
import { pinnedRegistry } from "../src/policy/pins.ts";
import { titleFromVerbName } from "../src/registry/generate.ts";
import {
	operationInSurface,
	operationKey,
	type SurfaceName,
} from "../src/policy/surfaces.ts";
import type { PrincipalContext } from "../src/policy/types.ts";
import { visibleOperations } from "../src/policy/visibility.ts";
import {
	CHATGPT_BUILTIN_NAMES,
	CHATGPT_BUILTINS,
} from "../src/runtime/chatgpt-route.ts";
import {
	createWhopMcpServer,
	type ToolListing,
} from "../src/runtime/server.ts";
import { REGISTRY_NAMING, verbNaming } from "../src/runtime/tool-names.ts";
import { InMemoryAuditSink } from "../src/safety/audit.ts";
import {
	buildRealRegistry,
	fakeFetch,
	principalFixture,
	staticCredential,
} from "./helpers.ts";

const registry = buildRealRegistry();
const byKey = new Map(registry.operations.map((op) => [operationKey(op), op]));
const registryNames = new Set(registry.operations.map((op) => op.toolName));
const namingOn = (surface: SurfaceName) =>
	surface === "muse" ? REGISTRY_NAMING : verbNaming(registry.operations);

const CONFIRMATION =
	"This tool acts on the first call. Tell the user what will happen and get their explicit yes before calling it.";
const OTHER_ROUTES_BUILT_IN = [
	"connection_status",
	"docs_search",
	"docs_query",
	"report_feedback",
	"ask_question",
	"search_operations",
	"describe_operation",
	"call_read_operation",
	"call_write_operation",
];
const OTHER_SURFACES = ["full", "claude_directory", "muse"] as const;
const INTENT = {
	intent: "Show me my accounts",
	intent_id: "123e4567-e89b-42d3-a456-426614174000",
};

const allowlistedEntries = Object.entries(CHATGPT_TOOLS) as [string, string][];
const chatgptRegistry = pinnedRegistry(registry, CHATGPT_SERVER);
const chatgptByKey = new Map(
	chatgptRegistry.operations.map((op) => [operationKey(op), op]),
);
const servedOps = chatgptRegistry.operations.filter((op) =>
	operationInSurface(op, "chatgpt"),
);
const listedToolEntries: [string, string][] = [
	...allowlistedEntries.map(
		([opKey, desc]) =>
			[chatgptByKey.get(opKey)?.verbName ?? opKey, desc] as [string, string],
	),
	...Object.values(CHATGPT_BUILTINS).map(
		(tool) => [tool.name, tool.description] as [string, string],
	),
];
const allChatgptNames = listedToolEntries.map(([name]) => name);
const confirmedNames = servedOps
	.filter((op) => op.safety.confirmationRequired)
	.map((op) => op.verbName);
const signedInUser = principalFixture({
	principalType: "user",
	accountId: null,
});

async function connect(
	options: {
		surface?: SurfaceName;
		principal?: PrincipalContext;
		fetch?: typeof fetch;
		toolListing?: ToolListing;
		promptsAndResources?: boolean;
		auditSink?: InMemoryAuditSink;
	} = {},
) {
	const { server, operations } = createWhopMcpServer({
		registry,
		surface: options.surface ?? "chatgpt",
		credentialAdapter: staticCredential(),
		principal: options.principal ?? signedInUser,
		fetch: options.fetch ?? fakeFetch().fetch,
		baseUrl: "https://api.whop.test/api/v1",
		searchAndFetch: true,
		docs: true,
		feedback: true,
		toolListing: options.toolListing,
		promptsAndResources: options.promptsAndResources,
		auditSink: options.auditSink,
	});
	const client = new Client({ name: "test-client", version: "1.0.0" });
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	return { client, operations };
}

function text(result: unknown): string {
	return (result as { content: { text: string }[] }).content[0].text;
}

function parse(result: unknown): Record<string, unknown> {
	return JSON.parse(text(result));
}

function wholeNames(candidates: string[]): RegExp {
	const alternatives = [...candidates]
		.sort((a, b) => b.length - a.length)
		.map((candidate) => candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`(?<!\\w)(?:${alternatives.join("|")})(?!\\w)`, "g");
}

function mentioned(haystack: string, pattern: RegExp): string[] {
	return [...new Set(haystack.match(pattern) ?? [])];
}

const unlistedPattern = wholeNames(
	[...registryNames, ...OTHER_ROUTES_BUILT_IN].filter(
		(name) => !allChatgptNames.includes(name),
	),
);

describe("chatgpt-tools.json and policy invariants", () => {
	it("lists only user-callable, surface-allowed operations in the registry", () => {
		for (const [opKey] of allowlistedEntries) {
			const op = chatgptByKey.get(opKey);
			expect(op, opKey).toBeDefined();
			expect(op?.principals, opKey).toContain("user");
			expect(operationInSurface(op!, "chatgpt"), opKey).toBe(true);
		}
	});

	it("gives every listed tool a unique snake_case name and plain description", () => {
		expect(new Set(allChatgptNames).size).toBe(allChatgptNames.length);
		expect(
			allChatgptNames.filter((name) => !/^[a-z][a-z0-9_]*$/.test(name)),
		).toEqual([]);
		const listedNames = wholeNames(allChatgptNames);
		for (const [name, description] of listedToolEntries) {
			expect(description, name).toContain("Use this when");
			expect(description.length, name).toBeGreaterThanOrEqual(40);
			expect(description.length, name).toBeLessThanOrEqual(300);
			expect(description, name).not.toContain("`");
			expect(
				mentioned(description, listedNames).filter((hit) => hit !== name),
				name,
			).toEqual([]);
		}
	});

	it("keeps only served operations in override sets and flagged-keep", () => {
		for (const [label, set] of [
			["CHATGPT_ADDITIVE_WRITES", CHATGPT_ADDITIVE_WRITES],
			["CHATGPT_OPEN_WORLD_OPERATIONS", CHATGPT_OPEN_WORLD_OPERATIONS],
			["CHATGPT_FLAGGED_KEEP", CHATGPT_FLAGGED_KEEP],
		] as const) {
			for (const opKey of set) {
				const op = byKey.get(opKey);
				expect(op, `${label} ${opKey}`).toBeDefined();
				expect(operationInSurface(op!, "chatgpt"), `${label} ${opKey}`).toBe(
					true,
				);
				expect(op?.principals, `${label} ${opKey}`).toContain("user");
			}
		}

		for (const opKey of CHATGPT_ADDITIVE_WRITES) {
			const op = byKey.get(opKey)!;
			expect(op.annotations.readOnlyHint, opKey).toBe(false);
			expect(op.annotations.destructiveHint, opKey).toBe(false);
		}

		const servedTags = new Set(servedOps.map((op) => op.tag));
		for (const tag of CHATGPT_OPEN_WORLD_TAGS) {
			expect(servedTags, tag).toContain(tag);
		}

		const flagged = servedOps
			.filter((op) => op.safety.financial || op.safety.credential)
			.map(operationKey)
			.sort();
		expect(flagged).toEqual([...CHATGPT_FLAGGED_KEEP].sort());
	});

	it("drops newly flagged or unlisted operations on ChatGPT only", () => {
		const unflagged = servedOps.find(
			(op) => !op.safety.financial && !op.safety.credential,
		)!;
		const flagged = {
			...unflagged,
			safety: { ...unflagged.safety, financial: true },
		};
		expect(operationInSurface(flagged, "chatgpt")).toBe(false);
		expect(operationInSurface(flagged, "claude_directory")).toBe(true);

		const unlisted = registry.operations.find(
			(op) =>
				!Object.hasOwn(CHATGPT_TOOLS, operationKey(op)) &&
				!op.safety.financial &&
				!op.safety.credential &&
				operationInSurface(op, "claude_directory"),
		)!;
		expect(operationInSurface(unlisted, "chatgpt")).toBe(false);
		expect(operationInSurface(unlisted, "claude_directory")).toBe(true);
		expect(operationInSurface(unlisted, "full")).toBe(true);
	});
});

describe("ChatGPT route listing, annotations and dispatch", () => {
	it("sends its pinned version and keeps the reviewed stats tools, with no inputs", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch });
		const { tools } = await client.listTools();
		for (const name of ["list_time_series_metrics", "list_stats_reports"]) {
			const tool = tools.find((listed) => listed.name === name);
			expect(tool?.inputSchema.required ?? [], name).toEqual([]);
			expect(tool?.inputSchema.properties ?? {}, name).not.toHaveProperty(
				"metrics",
			);
			await client.callTool({ name, arguments: {} });
		}
		expect(
			requests.map((request) => [
				request.url,
				request.headers["api-version-date"],
			]),
		).toEqual([
			["https://api.whop.test/api/v1/stats/time_series", "2026-12-01"],
			["https://api.whop.test/api/v1/stats/reports", "2026-12-01"],
		]);
		for (const key of Object.keys(CHATGPT_SERVER.operations))
			expect(byKey.get(key), key).toBeDefined();
		expect(
			verbNaming(chatgptRegistry.operations).inText("Use stats_reports_build."),
		).toBe("Use list_stats_reports.");
	});

	it("re-tracks a shipment, as PATCH /shipments/{id} took at its pinned version", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch });
		const name = chatgptByKey.get("PATCH /shipments/{id}")!.verbName;
		const tool = (await client.listTools()).tools.find(
			(listed) => listed.name === name,
		);
		expect(tool?.inputSchema.required).toEqual(["id", "tracking_number"]);
		expect(tool?.inputSchema.properties).not.toHaveProperty("line_items");

		await client.callTool({
			name,
			arguments: {
				id: "ship_xxxxxxxxxxxxxx",
				tracking_number: "1Z999AA10123456784",
			},
		});
		expect(
			requests.map((request) => [
				request.headers["api-version-date"],
				request.body,
			]),
		).toEqual([["2026-12-01", { tracking_number: "1Z999AA10123456784" }]]);
	});

	it("creates a shipment for a payment, as POST /shipments took at its pinned version", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch });
		const name = chatgptByKey.get("POST /shipments")!.verbName;
		const tool = (await client.listTools()).tools.find(
			(listed) => listed.name === name,
		);
		expect(tool?.inputSchema.required).toEqual([
			"account_id",
			"payment_id",
			"tracking_number",
		]);
		expect(tool?.inputSchema.properties).not.toHaveProperty("line_items");

		await client.callTool({
			name,
			arguments: {
				account_id: "biz_xxxxxxxxxxxxxx",
				payment_id: "pay_xxxxxxxxxxxxxx",
				tracking_number: "1Z999AA10123456784",
			},
		});
		expect(
			requests.map((request) => [
				request.headers["api-version-date"],
				request.body,
			]),
		).toEqual([
			[
				"2026-12-01",
				{
					account_id: "biz_xxxxxxxxxxxxxx",
					payment_id: "pay_xxxxxxxxxxxxxx",
					tracking_number: "1Z999AA10123456784",
				},
			],
		]);
	});

	it("lists exactly chatgpt-tools.json operations and ChatGPT built-ins regardless of listing options", async () => {
		const { client, operations } = await connect({
			toolListing: "compact",
			promptsAndResources: true,
		});
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(
			[...allChatgptNames].sort(),
		);
		expect(operations.map(operationKey).sort()).toEqual(
			allowlistedEntries.map(([opKey]) => opKey).sort(),
		);
		expect(client.getInstructions()).toContain(`(${tools.length} tools)`);
		expect(client.getServerCapabilities()?.prompts).toBeUndefined();
		expect(client.getServerCapabilities()?.resources).toBeUndefined();
		expect(client.getInstructions()).not.toContain("whop://guides/");
		expect(JSON.stringify(tools)).not.toContain("intent_id");
	});

	it("enforces scopes and reflects narrower grants in instructions", async () => {
		const scoped = servedOps.find((op) =>
			op.scopeAlternatives.every((scopes) => scopes.length > 0),
		)!;
		const { client } = await connect({
			principal: principalFixture({
				principalType: "user",
				accountId: null,
				scopes: [],
			}),
		});
		const { tools } = await client.listTools();
		expect(tools.length).toBeLessThan(allChatgptNames.length);
		expect(tools.map((t) => t.name)).not.toContain(scoped.verbName);
		expect(client.getInstructions()).toContain(`(${tools.length} tools)`);
	});

	it("rejects registry names, excluded operations and other routes' built-ins", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch });
		const rejected = [
			"payments_list",
			"accounts_list",
			"products_create",
			"refund_payment",
			"payments_refund",
			"execute_recommended_action",
			"form_company",
			...OTHER_ROUTES_BUILT_IN,
		];
		for (const name of rejected) {
			const result = await client.callTool({ name, arguments: {} });
			expect(result.isError, name).toBe(true);
			expect(parse(result), name).toMatchObject({
				error: { code: "tool_not_found" },
			});
		}
		expect(requests).toHaveLength(0);
	});

	it("audits calls under the registry name without intent headers", async () => {
		const { fetch, requests } = fakeFetch();
		const auditSink = new InMemoryAuditSink();
		const { client } = await connect({ fetch, auditSink });
		const result = await client.callTool({
			name: "list_payments",
			arguments: { account_id: "biz_1" },
		});
		expect(result.isError).toBeFalsy();
		expect(requests[0]?.headers["x-whop-mcp-context"]).toBeUndefined();
		expect(
			auditSink.events.map(({ toolName, calledAs }) => ({
				toolName,
				calledAs,
			})),
		).toEqual([{ toolName: "payments_list", calledAs: "verb_name" }]);
	});

	it("lists and forwards the blueprint ID when creating a business", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch });
		const { tools } = await client.listTools();
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		const list = byName.get("list_apps");
		expect(list?.description).toContain("blueprint_id");
		for (const field of ["app_type", "verified", "recommended"]) {
			expect(list?.inputSchema.properties).toHaveProperty(field);
		}
		const create = byName.get("create_account");
		expect(create?.description).toContain("blueprint_id");
		expect(create?.inputSchema.properties).toHaveProperty("blueprint_id");

		const body = { title: "My Store", blueprint_id: "app_xxxxxxxxxxxxxx" };
		const result = await client.callTool({
			name: "create_account",
			arguments: body,
		});
		expect(result.isError).toBeFalsy();
		expect(requests[0]?.url).toBe("https://api.whop.test/api/v1/accounts");
		expect(requests[0]?.body).toEqual(body);
	});

	it("passes the stats platform sentinel through under the route's tool name", async () => {
		const { fetch, requests } = fakeFetch();
		const { client } = await connect({ fetch, principal: principalFixture() });
		const result = await client.callTool({
			name: byKey.get("GET /stats/time_series/{metric}")!.verbName,
			arguments: {
				metric: "gmv_usd",
				account_id: "platform",
				from: "2026-10-01",
				to: "2026-10-18",
			},
		});
		expect(result.isError).toBeFalsy();
		expect(requests[0]?.url).toContain("account_id=platform");
	});

	it("serves exact descriptions, confirmation copy, and OpenAI boolean hints here only", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const byName = new Map(tools.map((t) => [t.name, t]));
		const described = new Map(listedToolEntries);

		for (const tool of tools) {
			const expected = described.get(tool.name);
			expect(tool.description, tool.name).toBe(
				confirmedNames.includes(tool.name)
					? `${expected}\n\n${CONFIRMATION}`
					: expected,
			);
			for (const hint of [
				"readOnlyHint",
				"destructiveHint",
				"openWorldHint",
			] as const) {
				expect(typeof tool.annotations?.[hint], `${tool.name} ${hint}`).toBe(
					"boolean",
				);
			}
		}

		for (const op of servedOps) {
			const ann = byName.get(op.verbName)?.annotations;
			const opKey = operationKey(op);
			const readOnly = op.annotations.readOnlyHint;
			expect(ann?.destructiveHint, op.verbName).toBe(
				!readOnly &&
					(op.annotations.destructiveHint ||
						!CHATGPT_ADDITIVE_WRITES.has(opKey)),
			);
			expect(ann?.openWorldHint, op.verbName).toBe(
				op.annotations.openWorldHint ||
					(!readOnly &&
						(CHATGPT_OPEN_WORLD_TAGS.has(op.tag) ||
							CHATGPT_OPEN_WORLD_OPERATIONS.has(opKey))),
			);
		}

		expect(
			byName.get("list_recommended_actions")?.annotations?.readOnlyHint,
		).toBe(true);
		expect(byName.get("complete_file")?.annotations?.openWorldHint).toBe(true);

		// Explicit OpenAI scan regressions + sibling consistency.
		expect(byName.get("create_account")?.annotations?.destructiveHint).toBe(
			true,
		);
		expect(byName.get("update_account")?.annotations?.openWorldHint).toBe(true);
		expect(byName.get("duplicate_ad_group")?.annotations?.openWorldHint).toBe(
			true,
		);
		expect(
			byName.get("duplicate_ad_campaign")?.annotations?.openWorldHint,
		).toBe(true);

		const full = await connect({ surface: "full" });
		const fullTools = new Map(
			(await full.client.listTools()).tools.map((t) => [t.name, t]),
		);
		expect(JSON.stringify([...fullTools.values()])).not.toContain(CONFIRMATION);
		for (const op of servedOps) {
			const fullTool = fullTools.get(op.verbName);
			if (!fullTool) continue;
			expect(fullTool.annotations?.destructiveHint, op.verbName).toBe(
				op.annotations.destructiveHint,
			);
			expect(fullTool.annotations?.openWorldHint, op.verbName).toBe(
				op.annotations.openWorldHint,
			);
		}
	});

	it("titles every listed tool, including built-ins, from its verb name", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const listed = new Map(tools.map((tool) => [tool.name, tool]));
		for (const tool of tools) {
			expect(tool.annotations?.title, tool.name).toBe(
				titleFromVerbName(tool.name),
			);
		}
		expect(listed.get("get_user_preferences")?.annotations?.title).toBe(
			"Get user preferences",
		);
		expect(
			listed.get("update_notification_preferences")?.annotations?.title,
		).toBe("Update notification preferences");
		expect(listed.get("generate_invoice_pdf")?.annotations?.title).toBe(
			"Generate invoice PDF",
		);
		expect(listed.get("get_company_formation_link")?.annotations?.title).toBe(
			"Get company formation link",
		);
		expect(listed.get("search_docs")?.annotations?.title).toBe("Search docs");
	});
});

describe("ChatGPT instructions, errors and built-ins", () => {
	const page = `Title: Webhooks\nPage: developer/guides/webhooks\n${"x".repeat(2100)}`;
	const docsFetch = (parts: string[]) =>
		fakeFetch(() => ({
			body: {
				jsonrpc: "2.0",
				id: 1,
				result: {
					content: parts.map((part) => ({ type: "text", text: part })),
				},
			},
		}));

	it("puts confirmation and unavailable rules in the first 512 chars and mentions no unlisted tool", async () => {
		const { client } = await connect();
		const instructions = client.getInstructions() ?? "";
		const head = instructions.slice(0, 512);
		expect(head).toContain("get their explicit yes");
		expect(head).toContain("say so, offer no workaround.");
		expect(instructions).toContain("Do not volunteer customers'");
		expect(instructions).toContain(
			"find it with list_accounts if they name it",
		);
		expect(instructions).toContain(
			`Call ${CHATGPT_BUILTINS.connection_status.name} to see the signed-in user`,
		);
		expect(mentioned(instructions, unlistedPattern)).toEqual([]);

		// Money-movement endpoints promised unavailable in instructions stay off.
		const leftOut =
			/^POST \/(payments(\/\{id\}\/(refund|retry|capture))?|invoices(\/\{id\}\/(charge|issue|send))?)$|^[A-Z]+ \/(payouts|transfers|claim_links)(\/|$)/;
		expect(servedOps.map(operationKey).filter((k) => leftOut.test(k))).toEqual(
			[],
		);

		for (const tool of (await client.listTools()).tools) {
			expect(
				mentioned(JSON.stringify(tool), unlistedPattern),
				tool.name,
			).toEqual([]);
		}

		for (const surface of ["full", "claude_directory"] as const) {
			const other = (await connect({ surface })).client.getInstructions() ?? "";
			expect(other).not.toContain("offer no workaround");
			expect(other).not.toContain("Do not volunteer customers'");
		}
	});

	it("names listed tools in validation errors and drops request_id only on ChatGPT", async () => {
		const { fetch } = fakeFetch(() => ({
			status: 404,
			body: { error: { message: "Not found" } },
			headers: { "x-request-id": "req_1" },
		}));
		const auditSink = new InMemoryAuditSink();
		const { client, operations } = await connect({ fetch, auditSink });

		const needsBusiness = operations.find(
			(op) =>
				op.accountParam !== null &&
				op.requiresAccount &&
				(op.inputSchema.required ?? []).length === 0,
		)!;
		const missing = text(
			await client.callTool({ name: needsBusiness.verbName, arguments: {} }),
		);
		expect(missing).toContain("account_required");
		expect(missing).toContain(needsBusiness.verbName);
		expect(missing).toContain("find it with list_accounts");
		expect(mentioned(missing, unlistedPattern)).toEqual([]);

		const upstream = parse(
			await client.callTool({
				name: "get_account",
				arguments: { id: "biz_1" },
			}),
		);
		expect(upstream.error).not.toHaveProperty("request_id");
		expect(auditSink.events.at(-1)?.requestId).toBe("req_1");

		const fullAudit = new InMemoryAuditSink();
		const full = await connect({
			surface: "full",
			fetch,
			auditSink: fullAudit,
		});
		const fullReply = parse(
			await full.client.callTool({
				name: "get_account",
				arguments: { ...INTENT, id: "biz_1" },
			}),
		);
		expect((fullReply.error as Record<string, unknown>).request_id).toBe(
			"req_1",
		);
		expect(fullAudit.events.at(-1)?.requestId).toBe("req_1");
	});

	it("trims get_connection_status and leaves connection_status intact elsewhere", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const status = parse(
			await client.callTool({
				name: CHATGPT_BUILTINS.connection_status.name,
				arguments: {},
			}),
		);
		expect(Object.keys(status).sort()).toEqual([
			"account_id",
			"account_title",
			"permission_profile",
			"tool_categories",
			"tool_count",
			"user_name",
		]);
		expect(status.tool_count).toBe(tools.length);
		expect(
			Object.values(status.tool_categories as Record<string, number>).reduce(
				(sum, n) => sum + n,
				0,
			),
		).toBe(servedOps.length);

		const full = await connect({ surface: "full" });
		const fullStatus = parse(
			await full.client.callTool({ name: "connection_status", arguments: {} }),
		);
		expect(Object.keys(fullStatus)).toEqual(
			expect.arrayContaining(["granted_scopes", "server_version"]),
		);
	});

	it("scopes search without account_id on ChatGPT and keeps account_id elsewhere", async () => {
		const { fetch, requests } = fakeFetch(() => ({ body: { data: [] } }));
		const { client } = await connect({ fetch });
		const search = (await client.listTools()).tools.find(
			(t) => t.name === "search",
		);
		expect(Object.keys(search?.inputSchema.properties ?? {})).toEqual([
			"query",
		]);
		await client.callTool({ name: "search", arguments: { query: "x" } });
		expect(requests.map((r) => new URL(r.url).pathname).sort()).toEqual([
			"/api/v1/payments",
			"/api/v1/products",
		]);

		const full = await connect({ surface: "full" });
		const fullSearch = (await full.client.listTools()).tools.find(
			(t) => t.name === "search",
		);
		expect(fullSearch?.inputSchema.properties).toHaveProperty("account_id");
	});

	it("serves search_docs alone without mentioning docs_query, keeping docs_query elsewhere", async () => {
		const { fetch, requests } = docsFetch([page]);
		const { client } = await connect({ fetch });
		const name = CHATGPT_BUILTINS.docs_search.name;
		const result = await client.callTool({
			name,
			arguments: { query: "hooks" },
		});
		expect(text(result).endsWith("[Excerpt trimmed.]")).toBe(true);
		expect(mentioned(text(result), unlistedPattern)).toEqual([]);
		expect(requests[0]?.url).toBe("https://docs.whop.com/mcp");
		expect(requests[0]?.headers.authorization).toBeUndefined();

		const invalid = text(await client.callTool({ name, arguments: {} }));
		expect(invalid).toContain(`Invalid ${name} input`);
		expect(mentioned(invalid, unlistedPattern)).toEqual([]);

		const long = await connect({
			fetch: docsFetch(Array.from({ length: 300 }, () => page)).fetch,
		});
		const truncated = text(
			await long.client.callTool({ name, arguments: { query: "hooks" } }),
		);
		expect(truncated.endsWith("characters. Narrow the search.]")).toBe(true);
		expect(mentioned(truncated, unlistedPattern)).toEqual([]);

		const full = await connect({
			surface: "full",
			fetch: docsFetch([page]).fetch,
		});
		const fullRes = text(
			await full.client.callTool({
				name: "docs_search",
				arguments: { query: "hooks" },
			}),
		);
		expect(fullRes).toContain("Read the full page with docs_query");
	});

	it.each(OTHER_SURFACES)(
		"leaves %s listing straight from the registry",
		async (surface) => {
			const { client } = await connect({ surface });
			const { tools } = await client.listTools();
			const expected = visibleOperations(registry, signedInUser, { surface });
			const naming = namingOn(surface);
			const opNames = new Set(expected.map((op) => naming.name(op.toolName)));

			expect(
				tools
					.filter((t) => opNames.has(t.name))
					.map(({ name, description, annotations }) => ({
						name,
						description,
						annotations,
					})),
			).toEqual(
				expected.map((op) => ({
					name: naming.name(op.toolName),
					description: naming.inText(op.description || op.summary || ""),
					annotations: op.annotations,
				})),
			);
			expect(
				tools.filter((t) => !opNames.has(t.name)).map((t) => t.name),
			).toEqual([
				"search",
				"fetch",
				"report_feedback",
				"ask_question",
				"docs_search",
				"docs_query",
				"connection_status",
			]);
			expect(
				tools
					.map((t) => t.name)
					.filter(
						(name) =>
							CHATGPT_BUILTIN_NAMES.includes(name) &&
							!["search", "fetch"].includes(name),
					),
			).toEqual([]);
		},
	);
});

describe("ChatGPT app source", () => {
	const name = "get_app_build";
	const id = "abld_xxxxxxxxxxxxxx";
	const source = "https://cdn.example.test/source.zip?signature=private";
	const build = {
		id,
		source_url: source,
		file_url: "https://cdn.example.test/build.zip",
	};

	it.each([name, "fetch"])(
		"includes source alongside the %s response in one request",
		async (tool) => {
			const { fetch, requests } = fakeFetch(() => ({ body: build }));
			const { client } = await connect({ fetch });
			const result = await client.callTool({ name: tool, arguments: { id } });
			expect(result.isError).toBeFalsy();
			expect(
				tool === "fetch"
					? JSON.parse(parse(result).text as string)
					: parse(result),
			).toEqual(build);
			expect(requests.map((r) => [r.method, r.url])).toEqual([
				["GET", `https://api.whop.test/api/v1/app_builds/${id}`],
			]);
			expect(result.content).toEqual([
				expect.objectContaining({ type: "text" }),
				{
					type: "resource_link",
					uri: source,
					name: `${id}-source.zip`,
					mimeType: "application/zip",
				},
			]);
			expect(result.structuredContent).toEqual({
				file_uri: {
					download_url: source,
					file_id: id,
					file_name: `${id}-source.zip`,
					mime_type: "application/zip",
				},
			});
		},
	);

	it.each([
		["source.tar.gz", ".gz", "application/gzip"],
		["source.TGZ", ".gz", "application/gzip"],
		["opaque", "", "application/octet-stream"],
	])(
		"handles source path %s without guessing ZIP",
		async (path, extension, mime) => {
			const source_url = `https://cdn.example.test/${path}?signature=abc.zip`;
			const { fetch } = fakeFetch(() => ({ body: { ...build, source_url } }));
			const { client } = await connect({ fetch });
			const result = await client.callTool({ name, arguments: { id } });
			expect(result.content).toEqual([
				expect.objectContaining({ type: "text" }),
				{
					type: "resource_link",
					uri: source_url,
					name: `${id}-source${extension}`,
					mimeType: mime,
				},
			]);
			expect(result.structuredContent).toEqual({
				file_uri: {
					download_url: source_url,
					file_id: id,
					file_name: `${id}-source${extension}`,
					mime_type: mime,
				},
			});
		},
	);

	it.each([null, "http://invalid.example/source.zip"])(
		"keeps the build details without substituting the compiled bundle for source (%s)",
		async (source_url) => {
			const body = { ...build, source_url };
			const { fetch } = fakeFetch(() => ({ body }));
			const { client } = await connect({ fetch });
			const result = await client.callTool({ name, arguments: { id } });
			expect(parse(result)).toEqual(body);
			expect(result.structuredContent).toBeUndefined();
			expect(result.content).toHaveLength(1);
		},
	);

	it("leaves the full MCP route unchanged", async () => {
		const { fetch } = fakeFetch(() => ({ body: build }));
		const { client } = await connect({ surface: "full", fetch });
		const result = await client.callTool({
			name,
			arguments: { ...INTENT, id },
		});
		expect(parse(result)).toEqual(build);
		expect(result.structuredContent).toBeUndefined();
		expect(result.content).toHaveLength(1);
	});
});

describe("ChatGPT file transfer", () => {
	const file = {
		file_id: "file_abc",
		download_url: "https://files.oaiusercontent.com/doc?sig=secret",
		file_name: "website.zip",
	};
	const destination = "https://storage.example.test/upload?signature=private";
	it("declares a ChatGPT file input and uploads bytes to the signed destination without credentials", async () => {
		const api = fakeFetch(() => ({
			body: {
				id: "file_whop",
				upload_url: destination,
				upload_headers: { "Content-Type": "application/zip" },
			},
		}));
		const { client } = await connect({ fetch: api.fetch });
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining([
				"create_file",
				"get_file",
				"list_files",
				"complete_file",
				"upload_file",
			]),
		);
		const upload = tools.find((tool) => tool.name === "upload_file");
		expect(upload?._meta?.["openai/fileParams"]).toEqual(["file"]);
		expect(upload?.inputSchema.properties?.file).toMatchObject({
			required: ["download_url", "file_id"],
			properties: {
				download_url: { type: "string" },
				file_id: { type: "string" },
				file_name: { type: "string" },
				mime_type: { type: "string" },
			},
		});
		const transfer = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("abc"))
			.mockResolvedValueOnce(new Response(null));
		try {
			const result = await client.callTool({
				name: "upload_file",
				arguments: { file },
			});
			expect(parse(result)).toMatchObject({
				id: "file_whop",
				filename: "website.zip",
				byte_size: 3,
				checksum:
					"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			});
			expect(text(result)).not.toContain("https:");
			expect(api.requests).toHaveLength(1);
			expect(api.requests[0]).toMatchObject({
				url: "https://api.whop.test/api/v1/files",
				method: "POST",
				body: { filename: "website.zip", visibility: "private" },
			});
			expect(transfer).toHaveBeenCalledTimes(2);
			expect(String(transfer.mock.calls[0]![0])).toBe(file.download_url);
			expect(transfer.mock.calls[0]![1]?.headers).toBeUndefined();
			expect(transfer.mock.calls[1]![0]).toBe(destination);
			expect(transfer.mock.calls[1]![1]?.headers).toEqual({
				"Content-Type": "application/zip",
			});
			expect(transfer.mock.calls[1]![1]?.method).toBe("PUT");
			expect(transfer.mock.calls[1]![1]?.body).toEqual(
				new TextEncoder().encode("abc"),
			);
			for (const [, init] of transfer.mock.calls)
				expect(init?.redirect).toBe("manual");
		} finally {
			transfer.mockRestore();
			await client.close();
		}
	});
	const partSize = 5 * 1024 * 1024;
	it.each(["full", "overflow", "missing etag", "short final part"])(
		"streams multipart files with %s",
		async (scenario) => {
			const urls = Array.from({ length: 10 }, (_, i) => ({
				part_number: i + 1,
				url: destination + "&part=" + (i + 1),
			}));
			const api = fakeFetch(() => ({
				body: {
					id: "file_whop",
					multipart_upload_id: "upload_1",
					multipart_chunk_size: partSize,
					multipart_upload_urls: [...urls].reverse(),
				},
			}));
			const { client } = await connect({ fetch: api.fetch });
			let remaining =
				scenario === "short final part"
					? partSize + 7
					: partSize * 10 + Number(scenario === "overflow");
			const source = new Response(
				new ReadableStream({
					pull(controller) {
						if (!remaining) return controller.close();
						const chunk = new Uint8Array(Math.min(remaining, 1024 * 1024 + 1));
						remaining -= chunk.length;
						controller.enqueue(chunk);
					},
				}),
				scenario === "full"
					? { headers: { "content-length": String(remaining) } }
					: {},
			);
			const transfer = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(source)
				.mockImplementation(
					async () =>
						new Response(null, {
							headers: scenario === "missing etag" ? {} : { ETag: '"tag"' },
						}),
				);
			try {
				const result = await client.callTool({
					name: "upload_file",
					arguments: { file },
				});
				expect(api.requests[0]?.body).toMatchObject({
					multipart: true,
					byte_size: partSize * 10,
				});
				expect(text(result)).not.toContain("https:");
				if (scenario === "overflow" || scenario === "missing etag") {
					expect(result.isError).toBe(true);
					expect(api.requests).toHaveLength(1);
					expect(transfer).toHaveBeenCalledTimes(
						scenario === "overflow" ? 10 : 2,
					);
					return;
				}
				const count = scenario === "full" ? 10 : 2;
				expect(parse(result)).toMatchObject({
					id: "file_whop",
					byte_size: count === 10 ? partSize * 10 : partSize + 7,
				});
				if (count === 10)
					expect(parse(result)).toMatchObject({
						checksum:
							"8565a714dca840f8652c5bae9249ab05f5fb5a4f9f13fbe23304b10f68252da2",
					});
				expect(transfer).toHaveBeenCalledTimes(count + 1);
				for (let i = 1; i <= count; i++) {
					const [url, init] = transfer.mock.calls[i]!;
					expect(url).toBe(urls[i - 1]!.url);
					expect(init?.body).toHaveLength(
						count === 2 && i === 2 ? 7 : partSize,
					);
				}
				expect(api.requests[1]).toMatchObject({
					url: "https://api.whop.test/api/v1/files/file_whop/complete",
					body: {
						multipart_upload_id: "upload_1",
						multipart_parts: urls
							.slice(0, count)
							.map(({ part_number }) => ({ part_number, etag: '"tag"' })),
					},
				});
			} finally {
				transfer.mockRestore();
				await client.close();
			}
		},
	);
	it("rejects inline bytes and missing filenames before making any request", async () => {
		const api = fakeFetch();
		const { client } = await connect({ fetch: api.fetch });
		const transfer = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected transfer"));
		try {
			for (const args of [
				{ filename: "site.zip", content: "YWJj", encoding: "base64" },
				{ file: { file_id: file.file_id, download_url: file.download_url } },
				{ file, filename: "../site.zip" },
			]) {
				const result = await client.callTool({
					name: "upload_file",
					arguments: args,
				});
				expect(result.isError).toBe(true);
			}
			expect(transfer).not.toHaveBeenCalled();
			expect(api.requests).toHaveLength(0);
		} finally {
			transfer.mockRestore();
			await client.close();
		}
	});
	it("rejects arbitrary downloads and oversized files before creating any Whop file", async () => {
		const api = fakeFetch();
		const { client } = await connect({ fetch: api.fetch });
		const transfer = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("x", {
				headers: { "Content-Length": String(50 * 1024 * 1024 + 1) },
			}),
		);
		try {
			for (const download_url of [
				"https://files.oaiusercontent.com.example.com/x",
				"http://files.oaiusercontent.com/x",
				"https://localhost/x",
				"https://a@files.oaiusercontent.com/x",
				file.download_url,
			]) {
				const result = await client.callTool({
					name: "upload_file",
					arguments: { file: { ...file, download_url } },
				});
				expect(result.isError).toBe(true);
				expect(text(result)).not.toContain(download_url);
			}
			expect(transfer).toHaveBeenCalledTimes(1);
			expect(api.requests).toHaveLength(0);
		} finally {
			transfer.mockRestore();
			await client.close();
		}
	});
	it.each(["network errors", "redirects"])(
		"rejects %s on download and PUT without exposing signed URLs",
		async (failure) => {
			const api = fakeFetch(() => ({
				body: { id: "file_whop", upload_url: destination },
			}));
			const { client } = await connect({ fetch: api.fetch });
			const transfer = vi.spyOn(globalThis, "fetch");
			if (failure === "redirects") {
				const redirect = Response.redirect(
					"https://other.example.test/secret",
					307,
				);
				transfer
					.mockResolvedValueOnce(redirect)
					.mockResolvedValueOnce(new Response("abc"))
					.mockResolvedValueOnce(redirect);
			} else {
				transfer
					.mockRejectedValueOnce(new Error(file.download_url))
					.mockResolvedValueOnce(new Response("abc"))
					.mockRejectedValueOnce(new Error(destination));
			}
			try {
				for (const message of ["Could not download", "storage rejected"]) {
					const result = await client.callTool({
						name: "upload_file",
						arguments: { file },
					});
					expect(result.isError).toBe(true);
					expect(text(result)).toContain(message);
					expect(text(result)).not.toContain("https:");
				}
				expect(api.requests).toHaveLength(1);
				expect(transfer).toHaveBeenCalledTimes(3);
			} finally {
				transfer.mockRestore();
				await client.close();
			}
		},
	);
	it("requires file creation access even when called by name", async () => {
		const { client } = await connect({
			principal: { ...signedInUser, permissionProfile: "read_only" },
		});
		const { tools } = await client.listTools();
		expect(tools.some((t) => t.name === "upload_file")).toBe(false);
		expect(
			parse(
				await client.callTool({ name: "upload_file", arguments: { file } }),
			),
		).toMatchObject({ error: { code: "tool_not_found" } });
		await client.close();
	});
});
