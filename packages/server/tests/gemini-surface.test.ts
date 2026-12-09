import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
	GEMINI_TOOLS,
	GEMINI_V1_LISTING,
	GEMINI_V1_SERVER,
} from "../src/policy/gemini.ts";
import { pinnedRegistry } from "../src/policy/pins.ts";
import { RESTRICTED_FIELDS } from "../src/policy/redaction.ts";
import { operationInSurface, operationKey } from "../src/policy/surfaces.ts";
import { titleFromVerbName } from "../src/registry/generate.ts";
import type { JsonSchema } from "../src/registry/types.ts";
import { createWhopMcpServer } from "../src/runtime/server.ts";
import { verbNaming } from "../src/runtime/tool-names.ts";
import { InMemoryAuditSink } from "../src/safety/audit.ts";
import {
	buildRealRegistry,
	fakeFetch,
	principalFixture,
	staticCredential,
} from "./helpers.ts";

const rawRegistry = buildRealRegistry();
const rawByKey = new Map(
	rawRegistry.operations.map((op) => [operationKey(op), op]),
);
const registry = pinnedRegistry(rawRegistry, GEMINI_V1_SERVER);
const byKey = new Map(registry.operations.map((op) => [operationKey(op), op]));
const geminiOperations = registry.operations.filter((op) =>
	Object.hasOwn(GEMINI_TOOLS, operationKey(op)),
);
const geminiNames = geminiOperations.map((op) => op.verbName);
const frozenFor = (name: string) => {
	const operation = geminiOperations.find((op) => op.verbName === name);
	return operation ? GEMINI_TOOLS[operationKey(operation)] : undefined;
};

async function connect(
	options: { fetch?: typeof fetch; auditSink?: InMemoryAuditSink } = {},
) {
	const { server } = createWhopMcpServer({
		registry,
		surface: "gemini",
		toolListing: "compact",
		// Confirm the Gemini surface ignores caller flags even when turned on.
		searchAndFetch: true,
		docs: true,
		feedback: true,
		promptsAndResources: true,
		credentialAdapter: staticCredential(),
		principal: principalFixture({ principalType: "user", accountId: null }),
		fetch: options.fetch ?? fakeFetch().fetch,
		auditSink: options.auditSink,
		baseUrl: "https://api.whop.test/api/v1",
	});
	const client = new Client({ name: "test-client", version: "1.0.0" });
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	return client;
}

function resultText(result: unknown): string {
	return (result as { content: { text: string }[] }).content[0].text;
}

function parseResult(result: unknown): Record<string, unknown> {
	return JSON.parse(resultText(result));
}

function collect<T>(
	schema: JsonSchema,
	pick: (schema: JsonSchema) => T[],
): T[] {
	return [
		...pick(schema),
		...Object.values(schema.properties ?? {}).flatMap((child) =>
			collect(child, pick),
		),
		...(schema.items ? collect(schema.items, pick) : []),
		...[schema.anyOf, schema.oneOf, schema.allOf].flatMap(
			(options) => options?.flatMap((option) => collect(option, pick)) ?? [],
		),
	];
}

function schemaTypes(schema: JsonSchema): string[] {
	const raw = Array.isArray(schema.type)
		? schema.type
		: schema.type
			? [schema.type]
			: [];
	return schema.nullable && !raw.includes("null") ? [...raw, "null"] : raw;
}

describe("frozen gemini-v1.json compatibility with live OpenAPI", () => {
	it("names only user-callable, non-financial, non-credential operations under 24 tools", () => {
		const entries = Object.entries(GEMINI_TOOLS);
		expect(entries.length).toBeLessThan(24);
		for (const [opKey] of entries) {
			const op = byKey.get(opKey);
			expect(op, opKey).toBeDefined();
			expect(op?.principals, opKey).toContain("user");
			expect(op?.safety.financial, opKey).toBe(false);
			expect(op?.safety.credential, opKey).toBe(false);
			expect(operationInSurface(op!, "gemini"), opKey).toBe(true);
		}
	});

	it("keeps every frozen input compatible with the live OpenAPI contract", () => {
		for (const operation of geminiOperations) {
			const opKey = operationKey(operation);
			const frozen = GEMINI_TOOLS[opKey]!;
			const frozenProps = frozen.inputSchema.properties ?? {};
			const liveProps = operation.inputSchema.properties ?? {};
			const frozenRequired = frozen.inputSchema.required ?? [];

			expect(frozen.inputSchema.type, opKey).toBe("object");
			expect(frozen.inputSchema.additionalProperties, opKey).toBe(false);
			expect(frozenRequired, opKey).toEqual([...frozenRequired].sort());

			for (const req of operation.inputSchema.required ?? []) {
				expect(frozenRequired, `${opKey} missing required ${req}`).toContain(
					req,
				);
			}
			for (const req of frozenRequired) {
				expect(frozenProps, `${opKey} required ${req}`).toHaveProperty(req);
				expect(
					schemaTypes(frozenProps[req]),
					`${opKey} required ${req} must not be nullable`,
				).not.toContain("null");
			}

			for (const [name, frozenProp] of Object.entries(frozenProps)) {
				const liveProp = liveProps[name];
				expect(liveProp, `${opKey}.${name} removed from OpenAPI`).toBeDefined();

				// Keep every schema flat (no nested object inputs).
				expect(schemaTypes(frozenProp), `${opKey}.${name}`).not.toContain(
					"object",
				);
				if (frozenProp.items) {
					expect(
						schemaTypes(frozenProp.items),
						`${opKey}.${name}[]`,
					).not.toContain("object");
				}

				const liveTypes = schemaTypes(liveProp!);
				if (liveTypes.length > 0) {
					for (const type of schemaTypes(frozenProp)) {
						expect(liveTypes, `${opKey}.${name} type ${type}`).toContain(type);
					}
				}
				if (frozenProp.enum && liveProp?.enum) {
					for (const value of frozenProp.enum) {
						expect(
							liveProp.enum,
							`${opKey}.${name} enum ${String(value)}`,
						).toContain(value);
					}
				}
				if (frozenProp.items?.enum && liveProp?.items?.enum) {
					for (const value of frozenProp.items.enum) {
						expect(
							liveProp.items.enum,
							`${opKey}.${name}[] enum ${String(value)}`,
						).toContain(value);
					}
				}
			}
		}
	});

	it("names every tool verb first in snake_case with a matching title", () => {
		expect(new Set(geminiNames).size).toBe(geminiNames.length);
		for (const operation of geminiOperations) {
			const frozen = GEMINI_TOOLS[operationKey(operation)]!;
			expect(operation.verbName).toMatch(/^(list|get|create|update)_[a-z_]+$/);
			expect(frozen.annotations.title, operation.verbName).toBe(
				titleFromVerbName(operation.verbName),
			);
		}
	});
});

describe("gemini surface listing and dispatch", () => {
	it("sends its pinned version and keeps the published name of GET /stats/time_series", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const names = (await client.listTools()).tools.map((tool) => tool.name);
		expect(names).toHaveLength(20);
		expect(names).toContain("list_time_series_metrics");
		await client.callTool({ name: "list_time_series_metrics", arguments: {} });
		expect(requests[0]?.url).toBe(
			"https://api.whop.test/api/v1/stats/time_series",
		);
		expect(requests[0]?.headers["api-version-date"]).toBe("2026-11-30");
		for (const key of Object.keys(GEMINI_V1_SERVER.operations))
			expect(rawByKey.get(key), key).toBeDefined();
		expect(
			verbNaming(registry.operations).inText("Use stats_time-series_build."),
		).toBe("Use list_time_series_metrics.");
	});

	it("serves the frozen v1 contract verbatim with no built-ins, prompts, or resources", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		expect(client.getInstructions()).toBe(GEMINI_V1_LISTING.instructions);
		expect(client.getServerCapabilities()?.prompts).toBeUndefined();
		expect(client.getServerCapabilities()?.resources).toBeUndefined();
		expect(tools.map((tool) => tool.name).sort()).toEqual(
			[...geminiNames].sort(),
		);
		for (const tool of tools) {
			const frozen = frozenFor(tool.name)!;
			expect(tool.description, tool.name).toBe(frozen.description);
			expect(tool.inputSchema, tool.name).toEqual(frozen.inputSchema);
			expect(tool.annotations, tool.name).toEqual(frozen.annotations);
		}
	});

	it("names no tool in any description, parameter description, or instruction", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		const toolNames = new Set(
			registry.operations.flatMap((op) => [op.toolName, op.verbName]),
		);
		const texts = [
			client.getInstructions() ?? "",
			...tools.flatMap((tool) => [
				tool.description ?? "",
				...collect(tool.inputSchema as JsonSchema, (schema) =>
					schema.description ? [schema.description] : [],
				),
			]),
		];
		const named = texts.flatMap((text) =>
			(text.match(/[a-z]+(?:_[a-z]+)+/g) ?? []).filter((word) =>
				toolNames.has(word),
			),
		);
		expect([...new Set(named)]).toEqual([]);
	});

	it("marks reads read-only and every write destructive", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		const writes = tools.filter((tool) => !tool.annotations?.readOnlyHint);
		expect(writes.map((tool) => tool.name).sort()).toEqual([
			"create_checkout_configuration",
			"create_product",
			"create_shipment",
			"create_variant",
			"update_product",
			"update_shipment",
			"update_variant",
		]);
		for (const tool of tools) {
			expect(tool.annotations?.readOnlyHint, tool.name).toBeTypeOf("boolean");
			expect(tool.annotations?.destructiveHint, tool.name).toBe(
				!tool.annotations?.readOnlyHint,
			);
		}
	});

	it("calls operations by verb name and audits the registry name", async () => {
		const { fetch, requests } = fakeFetch();
		const auditSink = new InMemoryAuditSink();
		const client = await connect({ fetch, auditSink });
		const result = await client.callTool({
			name: "list_products",
			arguments: { account_id: "biz_1" },
		});
		expect(result.isError).toBeFalsy();
		expect(requests[0]?.method).toBe("GET");
		expect(requests[0]?.url).toContain("/products?account_id=biz_1");
		expect(auditSink.events[0]?.toolName).toBe("products_list");
		expect(auditSink.events[0]?.calledAs).toBe("verb_name");
	});

	it("rejects registry names, excluded tools, and all built-ins", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		for (const name of [
			"products_list",
			"refund_payment",
			"search_operations",
			"call_write_operation",
			"connection_status",
			"get_connection_status",
			"search",
			"search_docs",
		]) {
			const result = await client.callTool({ name, arguments: {} });
			expect(result.isError, name).toBe(true);
			expect(parseResult(result), name).toMatchObject({
				error: { code: "tool_not_found" },
			});
		}
		expect(requests).toHaveLength(0);
	});

	it("refuses unlisted inputs and idempotency_key before sending", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const unlisted = await client.callTool({
			name: "list_variants",
			arguments: { account_id: "biz_1", ip_address: "203.0.113.7" },
		});
		expect(unlisted.isError).toBe(true);
		expect(parseResult(unlisted)).toMatchObject({
			error: { code: "invalid_input" },
		});
		const idemp = await client.callTool({
			name: "create_product",
			arguments: {
				account_id: "biz_1",
				title: "Bowl",
				idempotency_key: "key_1",
			},
		});
		expect(idemp.isError).toBe(true);
		expect(parseResult(idemp)).toMatchObject({
			error: { code: "invalid_input" },
		});
		expect(requests).toHaveLength(0);
	});

	it.each([
		"list_products",
		"list_variants",
		"list_payments",
		"get_payment_summary",
		"list_members",
		"list_memberships",
		"list_shipments",
		"create_shipment",
	])(
		"consistently requires account_id on %s with account_required",
		async (name) => {
			const { fetch, requests } = fakeFetch();
			const client = await connect({ fetch });
			const args =
				name === "create_shipment"
					? { payment_id: "pay_1", tracking_number: "1Z999" }
					: {};
			const result = await client.callTool({ name, arguments: args });
			expect(result.isError).toBe(true);
			expect(parseResult(result)).toMatchObject({
				error: { code: "account_required" },
			});
			expect(requests).toHaveLength(0);
		},
	);

	it("strips restricted PII and secrets from answers and takes none as input", async () => {
		const { fetch } = fakeFetch(() => ({
			body: {
				data: [
					{
						id: "biz_1",
						title: "Shop",
						tax_identifiers: ["123"],
						client_secret: "sec_123",
					},
				],
			},
		}));
		const client = await connect({ fetch });
		const { tools } = await client.listTools();
		for (const tool of tools) {
			const restricted = collect(tool.inputSchema as JsonSchema, (schema) =>
				Object.keys(schema.properties ?? {}),
			).filter((name) => RESTRICTED_FIELDS.has(name));
			expect(restricted, tool.name).toEqual([]);
		}

		const result = await client.callTool({
			name: "list_accounts",
			arguments: {},
		});
		expect(result.isError).toBeFalsy();
		expect(resultText(result)).not.toContain("tax_identifiers");
		expect(resultText(result)).not.toContain("client_secret");
		expect(resultText(result)).toContain("Shop");
	});
});

describe("gemini draft listings and checkout links", () => {
	it("exposes visibility only on update tools and saves creates as hidden", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const { tools } = await client.listTools();
		const properties = (name: string) =>
			tools.find((candidate) => candidate.name === name)?.inputSchema
				.properties;

		for (const name of ["create_product", "create_variant"]) {
			expect(properties(name), name).not.toHaveProperty("visibility");
		}
		for (const name of ["update_product", "update_variant"]) {
			expect(properties(name), name).toHaveProperty("visibility");
		}

		const createdProduct = await client.callTool({
			name: "create_product",
			arguments: { account_id: "biz_1", title: "Ceramic bowl" },
		});
		expect(createdProduct.isError, resultText(createdProduct)).toBeFalsy();
		expect(requests[0]?.body).toMatchObject({
			account_id: "biz_1",
			title: "Ceramic bowl",
			visibility: "hidden",
		});

		const createdVariant = await client.callTool({
			name: "create_variant",
			arguments: {
				account_id: "biz_1",
				product_id: "prod_1",
				initial_price: 38,
			},
		});
		expect(createdVariant.isError, resultText(createdVariant)).toBeFalsy();
		expect(requests[1]?.body).toMatchObject({
			account_id: "biz_1",
			product_id: "prod_1",
			initial_price: 38,
			visibility: "hidden",
		});
	});

	it.each(["create_product", "create_variant"])(
		"refuses visibility on %s with draft guidance and sends nothing",
		async (name) => {
			const { fetch, requests } = fakeFetch();
			const client = await connect({ fetch });
			const result = await client.callTool({
				name,
				arguments: {
					account_id: "biz_1",
					title: "Bowl",
					visibility: "visible",
				},
			});
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain(`${name} doesn't take visibility`);
			expect(resultText(result)).toContain("saved hidden");
			expect(requests).toHaveLength(0);
		},
	);

	it.each([
		["update_product", "prod_1"],
		["update_variant", "plan_1"],
	])("publishes through %s when asked", async (name, id) => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const result = await client.callTool({
			name,
			arguments: { id, visibility: "visible" },
		});
		expect(result.isError, resultText(result)).toBeFalsy();
		expect(requests[0]?.method).toBe("PATCH");
		expect(requests[0]?.body).toEqual({ visibility: "visible" });
	});

	it("leaves visibility alone on update when omitted", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const result = await client.callTool({
			name: "update_variant",
			arguments: { id: "plan_1", stock: 25 },
		});
		expect(result.isError, resultText(result)).toBeFalsy();
		expect(requests[0]?.body).toEqual({ stock: 25 });
	});

	it("requires a non-null variant_id on create_checkout_configuration and refuses inline variants", async () => {
		const { fetch, requests } = fakeFetch();
		const client = await connect({ fetch });
		const { tools } = await client.listTools();
		const checkout = tools.find(
			(tool) => tool.name === "create_checkout_configuration",
		);
		expect(checkout?.inputSchema.required).toEqual(["variant_id"]);
		const properties = checkout?.inputSchema.properties as
			| Record<string, JsonSchema>
			| undefined;
		expect(properties?.variant_id.type).toBe("string");

		for (const badArgs of [
			{},
			{ variant_id: null },
			{ variant: { product_id: "prod_1", initial_price: 38 } },
		]) {
			const refused = await client.callTool({
				name: "create_checkout_configuration",
				arguments: badArgs,
			});
			expect(refused.isError, JSON.stringify(badArgs)).toBe(true);
			expect(parseResult(refused), JSON.stringify(badArgs)).toMatchObject({
				error: { code: "invalid_input" },
			});
		}
		expect(requests).toHaveLength(0);

		const ok = await client.callTool({
			name: "create_checkout_configuration",
			arguments: { variant_id: "plan_1" },
		});
		expect(ok.isError, resultText(ok)).toBeFalsy();
		expect(requests[0]?.body).toEqual({ variant_id: "plan_1" });
	});
});
