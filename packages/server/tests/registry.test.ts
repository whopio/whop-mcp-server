import { describe, expect, it } from "vitest";
import { buildRegistry, inferOperationName } from "../src/registry/generate.ts";
import {
	buildRealRegistry,
	findOperation,
	loadMetadata,
	loadOpenApiRaw,
} from "./helpers.ts";

const registry = buildRealRegistry();

describe("registry generation", () => {
	it("exposes guest tracking as a read", () => {
		const lookup = registry.operations.find(
			(op) => op.path === "/shipments/lookup",
		);
		expect(lookup?.safety.classification).toBe("read_only");
		expect(lookup?.profiles).toContain("read_only");
	});

	it("uses distinct CLI-compatible names for financing application reads", () => {
		expect(findOperation(registry, "financing-applications_list").path).toBe(
			"/financing_applications",
		);
		expect(findOperation(registry, "financing-applications_get").path).toBe(
			"/financing_applications/{id}",
		);
		expect(findOperation(registry, "accounts_financing-providers").path).toBe(
			"/accounts/{account_id}/financing_providers",
		);
	});

	it("classifies financing draft creation as an idempotent mutation", () => {
		const operation = findOperation(registry, "financing-applications_create");
		expect(operation.safety.classification).toBe("mutating");
		expect(operation.safety.idempotency).toBe("supported");
	});

	it("names financing writes distinctly and requires confirmation for submission", () => {
		const update = findOperation(registry, "financing-applications_update");
		const submit = findOperation(registry, "financing-applications_submit");
		expect(update.method).toBe("patch");
		expect(update.path).toBe("/financing_applications/{id}");
		expect(submit.method).toBe("post");
		expect(submit.path).toBe("/financing_applications/{id}/submit");
		expect(submit.safety.confirmationRequired).toBe(true);
	});

	// requires_account on the Rails controller reaches the spec as
	// x-whop-requires-account (and x-whop-account-alternatives).
	it("asks for the business where the API requires one for a user token", () => {
		const needsAccount = registry.operations
			.filter((op) => op.requiresAccount)
			.map((op) => op.toolName);
		expect(needsAccount).toEqual(
			expect.arrayContaining([
				"ad-campaigns_list",
				"members_list",
				"people_get",
				"products_create",
				"variants_create",
				"variants_list",
			]),
		);
		for (const toolName of [
			"ads_create",
			"financing-applications_list",
			"stats_time-series_get",
		]) {
			expect(findOperation(registry, toolName).requiresAccount).toBe(false);
		}
	});

	it("accepts the inputs the API takes in place of the business", () => {
		expect(
			findOperation(registry, "variants_list").accountAlternatives,
		).toEqual(["product_ids"]);
		expect(
			findOperation(registry, "team-members_list").accountAlternatives,
		).toEqual(["user_id", "user_ids"]);
	});

	it("keeps API-key-only operations off user tokens", () => {
		for (const toolName of ["accounts_me", "account-links_create"]) {
			const op = registry.operations.find((o) => o.toolName === toolName);
			expect(op?.principals).toEqual(["business", "app"]);
		}
	});

	it("declares ai_chat:read on the AI chat reads the backend enforces it on", () => {
		for (const toolName of ["ai-chats_list", "ai-chats_get"]) {
			const op = registry.operations.find((o) => o.toolName === toolName);
			expect(op?.scopeAlternatives).toEqual([["ai_chat:read"]]);
		}
	});

	it("exposes every experiment operation for user and business credentials", () => {
		const experiments = registry.operations.filter((op) =>
			op.path.startsWith("/experiments"),
		);
		expect(experiments.map((op) => op.toolName).sort()).toEqual([
			"experiments_activate",
			"experiments_create",
			"experiments_end",
			"experiments_exposures",
			"experiments_get",
			"experiments_list",
			"experiments_pause",
			"experiments_results",
			"experiments_update",
		]);
		for (const op of experiments) {
			expect(op.principals).toContain("user");
			expect(op.principals).toContain("business");
		}
	});

	it("covers every public operation: exposed, excluded, or pending review", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		let total = 0;
		for (const item of Object.values(doc.paths) as Record<string, unknown>[]) {
			for (const method of ["get", "post", "put", "patch", "delete"]) {
				if (item[method]) total++;
			}
		}
		expect(
			registry.operations.length +
				registry.exclusions.length +
				registry.meta.pendingReview.length,
		).toBe(total);
		for (const exclusion of registry.exclusions) {
			expect(exclusion.reason.length).toBeGreaterThan(0);
			expect(exclusion.owner.length).toBeGreaterThan(0);
		}
	});

	it("has no writes awaiting classification (add a safety.yml rule to expose them)", () => {
		expect(registry.meta.pendingReview.map((entry) => entry.operation)).toEqual(
			[],
		);
	});

	it("is deterministic", () => {
		expect(JSON.stringify(buildRealRegistry())).toBe(JSON.stringify(registry));
	});

	it("reads a request body that extends a shared component as one flat input", () => {
		// POST /payments is documented as `allOf: [{ $ref: PaymentInput }, { own fields }]`; a tool
		// sees one object whose properties and required names are the union of both halves.
		const operation = registry.operations.find(
			(op) => op.path === "/payments" && op.method === "post",
		);

		expect(operation).toBeDefined();
		expect(Object.keys(operation!.inputSchema.properties ?? {})).toEqual(
			expect.arrayContaining([
				"account_id",
				"variant_id",
				"line_items",
				"member_id",
				"confirmation_token",
			]),
		);
	});

	it("lists operations served only on the vault host as exclusions, since one base URL cannot route them", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		doc.paths["/payments/pci"] = {
			post: {
				...doc.paths["/payments"].post,
				operationId: "createPciPayment",
				"x-whop-vault": true,
				servers: [
					{
						url: "https://vault-api.whop.com/api/v1",
						"x-fern-server-name": "vault",
					},
				],
			},
		};

		const withVault = buildRegistry(doc, loadMetadata(), {
			openapiSha256: "test",
		});

		expect(withVault.operations.some((op) => op.path === "/payments/pci")).toBe(
			false,
		);
		const exclusion = withVault.exclusions.find(
			(entry) => entry.operation === "POST /payments/pci",
		);
		expect(exclusion?.reason).toMatch(/vault host/);
		expect(exclusion?.owner).toBe("vault-ingress");
		expect(
			withVault.operations.some(
				(op) => op.path === "/payments" && op.method === "post",
			),
		).toBe(true);
	});

	it("excludes account security operations that require a first-party session", () => {
		const sessionOnlyOperations = [
			"GET /users/me/passkeys",
			"POST /users/me/passkeys",
			"POST /users/me/passkeys/challenge",
			"DELETE /users/me/passkeys/{id}",
			"GET /users/me/oauth_grants",
			"POST /users/me/oauth_grants",
		];
		const excluded = registry.exclusions.map((entry) => entry.operation);
		const exposed = registry.operations.map(
			(operation) => `${operation.method.toUpperCase()} ${operation.path}`,
		);

		for (const operation of sessionOnlyOperations) {
			expect(excluded).toContain(operation);
			expect(exposed).not.toContain(operation);
		}
	});

	it("preserves the stable public tool names from the existing CLI surface", () => {
		const names = new Set(registry.operations.map((op) => op.toolName));
		for (const expected of [
			"accounts_me",
			"accounts_list",
			"ad-campaigns_create",
			"ad-campaigns_pause",
			"payments_refund",
			"partners_retrieve",
			"products_list",
			"swaps_quote",
			"transfers_create",
			"verifications_get",
			"users_me",
			"users_update-me",
		]) {
			expect(names, expected).toContain(expected);
		}
	});

	it("derives principals from the configured scope definitions", () => {
		const byName = new Map(registry.operations.map((op) => [op.toolName, op]));

		for (const toolName of [
			"bounties_cancel",
			"channels_create",
			"channels_get",
			"channels_list",
			"swaps_create",
			"transfers_create",
		]) {
			expect(byName.get(toolName)?.principals, toolName).toEqual([
				"user",
				"business",
				"app",
			]);
		}
		expect(byName.get("webhooks_create")?.principals).toEqual([
			"business",
			"app",
		]);
		for (const toolName of [
			"app-installations_get",
			"app-installations_list",
		]) {
			expect(byName.get(toolName)?.principals, toolName).toEqual([
				"user",
				"business",
				"app",
			]);
		}
		expect(byName.get("app-installations_update")?.principals).toEqual(["app"]);
		// security: [] means public — every principal.
		expect(byName.get("swaps_quote")?.principals).toEqual([
			"user",
			"business",
			"app",
		]);

		// payout:withdraw_funds IS user-grantable — the payout tools must stay.
		expect(byName.get("payouts_create")?.principals).toContain("user");
		expect(byName.get("accounts_list")?.principals).toEqual([
			"user",
			"business",
			"app",
		]);
	});

	it("mirrors every operation's OpenAPI security blocks into scopeAlternatives", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		for (const op of registry.operations) {
			const security = (doc.paths[op.path]?.[op.method]?.security ?? []) as {
				bearerAuth?: string[];
			}[];
			const alternatives =
				security.length > 0
					? security.map((alternative) =>
							[...(alternative.bearerAuth ?? [])].sort(),
						)
					: [[]];
			const key = `${op.method} ${op.path}`;
			expect(op.scopeAlternatives, key).toEqual(alternatives);
			expect(op.scopes, key).toEqual([...new Set(alternatives.flat())].sort());
		}
	});

	it("keeps AND-scopes within one alternative distinct from OR-alternatives", () => {
		const byName = new Map(registry.operations.map((op) => [op.toolName, op]));
		// The exact scope matrix is pinned once, in the backend's
		// open_api_schema_spec.rb; this exemplar only guards the shape.
		expect(byName.get("channel-members_delete")?.scopeAlternatives).toEqual([
			["dms:channel:manage", "dms:read"],
			["dms:channel:manage", "support_chat:read"],
			["chat:moderate"],
			["chat:read"],
		]);
		expect(byName.get("messages_delete")?.scopeAlternatives).toEqual([
			["dms:message:manage"],
			["chat:message:create"],
			["support_chat:message:create"],
			["livestream:chat:write"],
		]);
	});

	it("excludes operations no MCP principal can call", () => {
		// developer:manage_api_key is user: false and disallows both API-key
		// authorizations — only interactive dashboard sessions qualify.
		const names = new Set(registry.operations.map((op) => op.toolName));
		for (const dead of [
			"api-keys_create",
			"api-keys_delete",
			"api-keys_get",
			"api-keys_list",
			"api-keys_rotate",
			"api-keys_update",
		]) {
			expect(names, dead).not.toContain(dead);
		}
		const generated = registry.exclusions.filter(
			(entry) => entry.owner === "registry-generator",
		);
		expect(generated.length).toBeGreaterThanOrEqual(6);
		for (const entry of generated) {
			expect(entry.reason).toContain("configured scope definitions");
		}
	});

	it("excludes deprecated operations and names their successor", () => {
		const keys = new Set(
			registry.operations.map((op) => `${op.method.toUpperCase()} ${op.path}`),
		);
		const deprecated = registry.exclusions.filter(
			(entry) => entry.owner === "api-deprecation",
		);
		expect(deprecated.map((entry) => entry.operation)).toContain("GET /plans");
		for (const entry of deprecated) {
			expect(keys, entry.operation).not.toContain(entry.operation);
		}
		expect(
			deprecated.find((entry) => entry.operation === "GET /plans")?.reason,
		).toContain("Use GET /variants.");
	});

	it("fails on scopes missing from the scope definitions", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		const metadata = loadMetadata();
		expect(() =>
			buildRegistry(
				doc,
				{ ...metadata, scopeDefinitions: {} },
				{
					openapiSha256: "test",
				},
			),
		).toThrow(/No scope definition/);
	});

	it("tags the native surface and keeps it non-empty", () => {
		expect(registry.meta.nativeOperationCount).toBeGreaterThan(100);
		expect(
			registry.operations.filter((op) => op.surface === "legacy").length,
		).toBeGreaterThan(0);
		for (const op of registry.operations) {
			expect(["native", "legacy"], op.toolName).toContain(op.surface);
		}
	});

	it("flags known money-movement operations as financial + confirmed", () => {
		const byKey = new Map(
			registry.operations.map((op) => [
				`${op.method.toUpperCase()} ${op.path}`,
				op,
			]),
		);
		for (const key of [
			"POST /payments",
			"POST /payments/{id}/refund",
			"POST /payouts",
			"POST /withdrawals",
			"POST /transfers",
			"POST /bounties/{id}/cancel",
			"POST /wallets/send",
		]) {
			const op = byKey.get(key);
			if (!op) continue;
			expect(op.safety.financial, key).toBe(true);
			expect(op.safety.confirmationRequired, key).toBe(true);
		}
		expect(
			registry.operations.filter((op) => op.safety.financial).length,
		).toBeGreaterThan(10);
	});

	it("requires confirmation for invoice writes that can schedule collection", () => {
		const writes = registry.operations.filter(
			(operation) =>
				operation.tag === "Invoices" &&
				["post", "patch"].includes(operation.method) &&
				operation.path !== "/invoices/{id}/generate_pdf",
		);
		expect(writes.length).toBeGreaterThanOrEqual(2);
		for (const operation of writes) {
			expect(operation.safety, operation.toolName).toMatchObject({
				classification: "mutating",
				financial: true,
				externalPublication: true,
				confirmationRequired: true,
				idempotency: operation.method === "post" ? "required" : "none",
			});
		}
	});

	it("treats generating an invoice PDF as a plain mutation", () => {
		const operation = registry.operations.find(
			(op) => op.method === "post" && op.path === "/invoices/{id}/generate_pdf",
		);
		expect(operation?.safety).toMatchObject({
			classification: "mutating",
			financial: false,
			externalPublication: false,
			confirmationRequired: false,
			idempotency: "none",
		});
	});

	it("treats provider-backed payout quotes as idempotent mutations", () => {
		const operation = registry.operations.find(
			(op) => op.method === "post" && op.path === "/payouts/quotes",
		);
		expect(operation?.safety).toMatchObject({
			classification: "mutating",
			financial: false,
			idempotency: "required",
			confirmationRequired: false,
		});
	});

	it("treats setup intent creation as confirmed financial configuration", () => {
		const operation = registry.operations.find(
			(op) => op.method === "post" && op.path === "/setup_intents",
		);
		expect(operation).toBeDefined();
		expect(operation?.safety).toMatchObject({
			classification: "mutating",
			financial: true,
			externalPublication: true,
			idempotency: "required",
			confirmationRequired: true,
		});
		expect(operation?.surface).toBe("native");
		expect(operation?.annotations).toMatchObject({
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(operation?.profiles).toEqual(["admin"]);
	});

	it("requires admin confirmation before assigning partner attribution", () => {
		const operation = findOperation(
			registry,
			"partner-referral-requests_accept",
		);

		expect(operation.safety.financial).toBe(true);
		expect(operation.safety.confirmationRequired).toBe(true);
		expect(operation.safety.idempotency).toBe("required");
		expect(operation.profiles).toEqual(["admin"]);
	});

	it("pins the API version from the contract", () => {
		expect(registry.meta.apiVersionDate).toMatch(/^\d{4}-\d{2}-\d{2}/);
	});

	it("emits strict input schemas", () => {
		for (const op of registry.operations) {
			expect(op.inputSchema.additionalProperties, op.toolName).toBe(false);
			expect(op.inputSchema.type).toBe("object");
		}
	});

	it("keeps shared union body fields and requirements in tool inputs", () => {
		for (const op of registry.operations) {
			const schema = op.bodySchema;
			if (!schema || (!schema.oneOf && !schema.anyOf)) continue;

			for (const property of Object.keys(schema.properties ?? {})) {
				expect(op.inputSchema.properties, op.toolName).toHaveProperty(property);
			}
			for (const required of schema.required ?? []) {
				if (required === op.accountParam) continue;
				expect(op.inputSchema.required, op.toolName).toContain(required);
			}
		}

		const payout = registry.operations.find(
			(operation) => operation.toolName === "payouts_create",
		);
		expect(Object.keys(payout?.inputSchema.properties ?? {})).toHaveLength(13);
		expect(payout?.inputSchema.required).toEqual([
			"amount",
			"payout_method_id",
			"quote_token",
		]);
	});

	it("never exposes authorization or version headers as inputs", () => {
		for (const op of registry.operations) {
			const properties = Object.keys(op.inputSchema.properties ?? {});
			expect(properties).not.toContain("Authorization");
			expect(properties).not.toContain("Api-Version-Date");
		}
	});

	it("reserves intent attribution fields for the MCP runtime", () => {
		for (const op of registry.operations) {
			expect(op.inputSchema.properties, op.toolName).not.toHaveProperty(
				"intent",
			);
			expect(op.inputSchema.properties, op.toolName).not.toHaveProperty(
				"intent_id",
			);
		}
	});

	it("never requires the account parameter (the runtime injects it)", () => {
		for (const op of registry.operations) {
			if (!op.accountParam) continue;
			expect(op.inputSchema.required, op.toolName).not.toContain(
				op.accountParam,
			);
		}
	});

	it("annotates GETs read-only and deletes destructive", () => {
		for (const op of registry.operations) {
			if (op.method === "get") {
				expect(op.annotations.readOnlyHint, op.toolName).toBe(true);
			}
			// These deletes are reviewed as ordinary mutations. Every other delete is destructive.
			if (
				op.method === "delete" &&
				op.toolName !== "reactions_delete" &&
				op.toolName !== "automations_delete" &&
				op.toolName !== "automation-steps_delete"
			) {
				expect(op.safety.classification, op.toolName).toBe("destructive");
			}
		}
	});

	it("treats automation writes as ordinary mutations", () => {
		const names = [
			"automations_create",
			"automations_update",
			"automations_delete",
			"automations_publish",
			"automations_trigger",
			"automation-steps_create",
			"automation-steps_update",
			"automation-steps_delete",
			"automation-steps_preview",
			"automation-enrollments_cancel",
		];
		const writes = registry.operations.filter(
			(op) =>
				["Automations", "Automation Steps", "Automation Enrollments"].includes(
					op.tag,
				) && op.method !== "get",
		);
		expect(writes.map((op) => op.toolName).sort()).toEqual([...names].sort());
		for (const name of names) {
			const operation = findOperation(registry, name);
			expect(operation.safety.classification, name).toBe("mutating");
			expect(operation.safety.confirmationRequired, name).toBe(false);
			expect(operation.annotations.destructiveHint, name).toBe(false);
		}
	});

	it("marks every confirmation-gated operation destructive for host approval UIs", () => {
		for (const op of registry.operations) {
			if (
				op.safety.confirmationRequired ||
				op.safety.financial ||
				op.safety.credential
			) {
				expect(op.annotations.destructiveHint, op.toolName).toBe(true);
			}
		}
	});

	it("gates every financial and credential mutation behind confirmation", () => {
		for (const op of registry.operations) {
			if (op.method === "get") continue;
			if (op.safety.financial || op.safety.credential) {
				expect(op.safety.confirmationRequired, op.toolName).toBe(true);
			}
		}
	});

	it("keeps financial and credential operations out of read_only and standard", () => {
		for (const op of registry.operations) {
			if (op.safety.credential || op.safety.financial) {
				expect(op.profiles, op.toolName).toEqual(["admin"]);
			}
		}
	});

	it("restricts the read_only profile to read-only operations", () => {
		for (const op of registry.operations) {
			if (op.profiles.includes("read_only")) {
				expect(op.safety.classification, op.toolName).toBe("read_only");
			}
		}
	});

	it("includes every operation in the admin profile", () => {
		for (const op of registry.operations) {
			expect(op.profiles, op.toolName).toContain("admin");
		}
	});

	it("fails on duplicate tool names", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		doc.paths["/accounts/duplicate_me"] = {
			get: {
				operationId: "dupOne",
				tags: ["Accounts"],
				security: [{ bearerAuth: [] }],
			},
		};
		doc.paths["/accounts/duplicate_me/{id}"] = {
			get: {
				operationId: "dupTwo",
				tags: ["Accounts"],
				security: [{ bearerAuth: [] }],
			},
		};
		expect(() =>
			buildRegistry(doc, loadMetadata(), { openapiSha256: "x" }),
		).toThrow(/Duplicate tool name/);
	});

	it("fails on a missing operationId", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		delete doc.paths["/accounts"].get.operationId;
		expect(() =>
			buildRegistry(doc, loadMetadata(), { openapiSha256: "x" }),
		).toThrow(/Missing operationId/);
	});

	it("fails when an exclusion no longer matches the contract", () => {
		const metadata = loadMetadata();
		metadata.exclusions.exclusions.push({
			operation: "GET /does_not_exist",
			reason: "test",
			owner: "test",
		});
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/matches no operation/);
	});

	it("fails when a safety rule references a removed operation", () => {
		const metadata = loadMetadata();
		metadata.safety.rules.push({
			name: "stale-rule",
			match: { operations: ["POST /does_not_exist"] },
			set: { classification: "mutating" },
		});
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/unknown operation/);
	});

	it("marks core operations and records listed-schema omissions", () => {
		const core = registry.operations.filter((op) => op.core);
		expect(core.map((op) => op.toolName)).toContain("payments_list");
		expect(core.map((op) => op.toolName)).not.toContain("plans_create");
		expect(findOperation(registry, "payments_list").listedSchemaOmit).toEqual([
			"payment_methods",
		]);
		expect(
			findOperation(registry, "stats_time-series_get").listedSchemaOnly,
		).toContain("interval");
	});

	it("fails when listedSchemaOnly names an input the operation does not have", () => {
		const metadata = loadMetadata();
		metadata.overrides.overrides["GET /payouts"] = {
			listedSchemaOnly: ["not_a_field"],
		};
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/listedSchemaOnly "not_a_field" is not an input/);
	});

	it("fails when an operation sets both listedSchemaOmit and listedSchemaOnly", () => {
		const metadata = loadMetadata();
		metadata.overrides.overrides["GET /payments"] = {
			listedSchemaOmit: ["payment_methods"],
			listedSchemaOnly: ["statuses"],
		};
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/sets both listedSchemaOmit and listedSchemaOnly/);
	});

	it("fails when a core entry no longer matches the contract", () => {
		const metadata = loadMetadata();
		metadata.overrides.core = [
			...(metadata.overrides.core ?? []),
			"GET /does_not_exist",
		];
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/core entry "GET \/does_not_exist" matches no operation/);
	});

	it("fails when a core entry is excluded from the registry", () => {
		const metadata = loadMetadata();
		const excluded = metadata.exclusions.exclusions[0]?.operation;
		expect(excluded).toBeDefined();
		metadata.overrides.core = [
			...(metadata.overrides.core ?? []),
			excluded as string,
		];
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/excluded or pending review/);
	});

	it("fails when listedSchemaOmit names an input the operation does not have", () => {
		const metadata = loadMetadata();
		metadata.overrides.overrides["GET /payouts"] = {
			listedSchemaOmit: ["not_a_field"],
		};
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/"not_a_field" is not an input/);
	});

	it("fails when listedSchemaOmit names a required input", () => {
		const metadata = loadMetadata();
		metadata.overrides.overrides["POST /promo_codes"] = {
			listedSchemaOmit: ["code"],
		};
		expect(() =>
			buildRegistry(JSON.parse(loadOpenApiRaw()), metadata, {
				openapiSha256: "x",
			}),
		).toThrow(/"code" is required/);
	});

	it("drops an unclassified write into pendingReview instead of exposing it", () => {
		const doc = JSON.parse(loadOpenApiRaw());
		doc.paths["/accounts/new_unreviewed_thing"] = {
			post: {
				operationId: "newUnreviewedThing",
				tags: ["Some Future Tag"],
				security: [{ bearerAuth: [] }],
			},
		};
		const built = buildRegistry(doc, loadMetadata(), { openapiSha256: "x" });
		expect(
			built.operations.find(
				(o) => o.toolName === "some-future-tag_new_unreviewed_thing",
			),
		).toBeUndefined();
		expect(built.meta.pendingReview).toContainEqual({
			operation: "POST /accounts/new_unreviewed_thing",
			openapiOperationId: "newUnreviewedThing",
			tag: "Some Future Tag",
			surface: "legacy",
		});
	});

	it("keeps example IDs as documentation rather than validation constraints", () => {
		const operation = findOperation(registry, "ledger-accounts_get");
		expect(operation.inputSchema.properties?.id).toMatchObject({
			type: "string",
			example: "ldgr_xxxxxxxxxxxxx",
		});
		expect(operation).not.toHaveProperty("idPrefixes");
	});
});

describe("inferOperationName", () => {
	it("matches the CLI naming algorithm", () => {
		expect(inferOperationName("GET", "/accounts")).toBe("list");
		expect(inferOperationName("POST", "/accounts")).toBe("create");
		expect(inferOperationName("GET", "/accounts/{id}")).toBe("get");
		expect(inferOperationName("PATCH", "/accounts/{id}")).toBe("update");
		expect(inferOperationName("GET", "/accounts/me")).toBe("me");
		expect(inferOperationName("POST", "/swaps/quote")).toBe("quote");
		expect(inferOperationName("GET", "/swaps")).toBe("status");
		expect(inferOperationName("GET", "/partners/{id}")).toBe("retrieve");
		expect(inferOperationName("PATCH", "/users/me")).toBe("update-me");
		expect(inferOperationName("PATCH", "/payouts/methods/{id}")).toBe(
			"update-method",
		);
		expect(inferOperationName("DELETE", "/payouts/methods/{id}")).toBe(
			"delete-method",
		);
		expect(inferOperationName("GET", "/users/{id}/access/{resource_id}")).toBe(
			"access",
		);
	});
});

describe("generated tool schemas", () => {
	// JSON Schema (and OpenAPI) format names; "date_time" is not one of them.
	const knownFormats = new Set([
		"binary",
		"byte",
		"date",
		"date-time",
		"double",
		"duration",
		"email",
		"float",
		"hostname",
		"int32",
		"int64",
		"ipv4",
		"ipv6",
		"password",
		"regex",
		"time",
		"uri",
		"uri-reference",
		"uuid",
	]);

	function collectFormats(node: unknown, out: string[]): string[] {
		if (Array.isArray(node)) {
			for (const item of node) collectFormats(item, out);
		} else if (node !== null && typeof node === "object") {
			for (const [key, value] of Object.entries(node)) {
				if (key === "format" && typeof value === "string") out.push(value);
				else collectFormats(value, out);
			}
		}
		return out;
	}

	it("only uses valid JSON Schema formats", () => {
		const invalid = registry.operations.flatMap((op) =>
			collectFormats(op.inputSchema, [])
				.filter((format) => !knownFormats.has(format))
				.map((format) => `${op.toolName}: ${format}`),
		);
		expect(invalid).toEqual([]);
	});

	it("names real id prefixes and tools in hand-written descriptions", () => {
		const text = (key: string) =>
			JSON.stringify(
				registry.operations.find(
					(op) => `${op.method.toUpperCase()} ${op.path}` === key,
				),
			);
		expect(text("PATCH /courses/{id}")).toContain("cors_");
		expect(text("PATCH /course_lessons/{id}")).toContain("lesn_");
		expect(text("GET /refunds")).not.toContain("company_id");
		expect(text("PATCH /experiences/{id}")).not.toContain("NEVER USED");
		expect(findOperation(registry, "promo-codes_delete").summary).toBe(
			"Archive Promo Code",
		);
	});
});
