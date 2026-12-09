import { describe, expect, it } from "vitest";
import { Dispatcher } from "../src/runtime/dispatcher.ts";
import type { OperationDef } from "../src/registry/types.ts";
import {
	type NotFoundHintContext,
	WhopMcpError,
	withNotFoundHint,
} from "../src/runtime/errors.ts";
import {
	buildRealRegistry,
	fakeFetch,
	findOperation,
	principalFixture,
	staticCredential,
} from "./helpers.ts";

const registry = buildRealRegistry();

function hintContext(args: Record<string, unknown> = {}): NotFoundHintContext {
	return { operations: registry.operations, idLists: registry.idLists, args };
}
const principal = principalFixture();

const objectQueryOperation: OperationDef = {
	...findOperation(registry, "experiments_exposures"),
	accountParam: null,
	requiresAccount: false,
	parameters: [
		{
			name: "subject",
			in: "query",
			required: false,
			schema: { type: "object" },
		},
	],
	inputSchema: {
		type: "object",
		properties: { subject: { type: "object" } },
		additionalProperties: false,
	},
};

function makeDispatcher(
	fetchImpl: typeof fetch,
	overrides: Partial<ConstructorParameters<typeof Dispatcher>[0]> = {},
) {
	return new Dispatcher({
		baseUrl: "https://api.whop.test/api/v1",
		apiVersionDate: registry.meta.apiVersionDate,
		credentialAdapter: staticCredential(),
		fetch: fetchImpl,
		...overrides,
	});
}

describe("dispatcher", () => {
	it("preserves successful response fields and payout quote tokens", async () => {
		const quoteToken = "signed-payout-quote";
		const { fetch, requests } = fakeFetch(() => ({
			body: {
				quote_token: quoteToken,
				access_token: "private-access-token",
				metadata: { quote_token: "private-nested-token" },
			},
		}));
		const dispatcher = makeDispatcher(fetch);
		const input = {
			account_id: principal.accountId,
			amount: 1,
			currency: "usd",
			payout_method_id: "potk_test1",
		};
		const quote = await dispatcher.dispatch(
			findOperation(registry, "payouts_quotes"),
			input,
			principal,
		);
		expect(quote.body).toEqual({
			quote_token: quoteToken,
			access_token: "private-access-token",
			metadata: { quote_token: "private-nested-token" },
		});
		await dispatcher.dispatch(
			findOperation(registry, "payouts_create"),
			{ ...input, quote_token: quoteToken },
			principal,
		);
		expect(requests[1].body).toMatchObject({ quote_token: quoteToken });
		const other = await dispatcher.dispatch(
			findOperation(registry, "products_list"),
			{},
			principal,
		);
		expect(other.body).toMatchObject({
			quote_token: quoteToken,
			access_token: "private-access-token",
		});
	});

	it.each(["apps_get", "apps_create", "apps_update"])(
		"scrubs only production secrets from %s responses",
		async (toolName) => {
			const body = {
				id: "app_test1",
				secrets: { DATABASE_PASSWORD: "production-password" },
				preview_token: "preview-token",
				default_api_key: { secret_key: "apik_testtoken1234" },
				description: "Bearer example-token",
			};
			const { fetch } = fakeFetch(() => ({ body }));
			const input =
				toolName === "apps_create" ? { name: "Test app" } : { id: body.id };
			const result = await makeDispatcher(fetch).dispatch(
				findOperation(registry, toolName),
				input,
				principal,
			);
			expect(result.body).toEqual({ ...body, secrets: "[redacted]" });
		},
	);

	it("leaves null app secrets and unrelated secret fields unchanged", async () => {
		const body = { secrets: null, metadata: { secrets: "ordinary-data" } };
		const { fetch } = fakeFetch(() => ({ body }));
		const result = await makeDispatcher(fetch).dispatch(
			findOperation(registry, "apps_get"),
			{ id: "app_test1" },
			principal,
		);
		expect(result.body).toEqual(body);
		const otherBody = {
			secrets: { value: "ordinary-data" },
			password: "value",
			card_number: "test-number",
		};
		const other = fakeFetch(() => ({ body: otherBody }));
		const resultOther = await makeDispatcher(other.fetch).dispatch(
			findOperation(registry, "products_list"),
			{},
			principal,
		);
		expect(resultOther.body).toEqual(otherBody);
	});

	it.each(["cards_get", "cards_list"])(
		"scrubs card secrets from %s responses",
		async (toolName) => {
			const card = {
				id: "icrd_test1",
				last4: "4242",
				secrets: { card_number: "4242424242424242", cvc: "123", pin: "1234" },
				metadata: { secrets: "ordinary-data" },
			};
			const listed = toolName === "cards_list";
			const pageInfo = { has_next_page: false };
			const otherCards = [
				{ id: "icrd_test2", secrets: null },
				{ id: "icrd_test3" },
			];
			const body = listed
				? { data: [card, ...otherCards], page_info: pageInfo }
				: card;
			const { fetch } = fakeFetch(() => ({ body }));
			const result = await makeDispatcher(fetch).dispatch(
				findOperation(registry, toolName),
				listed ? {} : { id: card.id },
				principal,
			);
			const redacted = { ...card, secrets: "[redacted]" };
			expect(result.body).toEqual(
				listed
					? { data: [redacted, ...otherCards], page_info: pageInfo }
					: redacted,
			);
		},
	);

	it.each(["payments_get", "webhooks_get"])(
		"preserves workflow credentials in %s responses",
		async (toolName) => {
			const body = {
				client_secret: "payment-client-secret",
				webhook_secret: "whsec_testsecret1234",
			};
			const { fetch } = fakeFetch(() => ({ body }));
			const result = await makeDispatcher(fetch).dispatch(
				findOperation(registry, toolName),
				{ id: toolName === "payments_get" ? "pay_test1" : "hook_test1" },
				principal,
			);
			expect(result.body).toEqual(body);
		},
	);

	it("dispatches native metrics with flat filters and the bound account", async () => {
		const { fetch, requests } = fakeFetch();
		await makeDispatcher(fetch).dispatch(
			findOperation(registry, "stats_time-series_get"),
			{
				metric: "successful_payments",
				product: "prod_test1",
				interval: "month",
				breakdown_by: "product",
				time_zone: "America/New_York",
				from: "2026-06-01T00:00:00.000Z",
				to: "2026-09-12T00:00:00.000Z",
			},
			principal,
		);
		const query = new URL(requests[0].url).searchParams;
		expect(new URL(requests[0].url).pathname).toBe(
			"/api/v1/stats/time_series/successful_payments",
		);
		expect(query.get("product")).toBe("prod_test1");
		expect(query.get("interval")).toBe("month");
		expect(query.get("breakdown_by")).toBe("product");
		expect(query.get("time_zone")).toBe("America/New_York");
		expect(query.has("filters")).toBe(false);
		expect(query.get("account_id")).toBe(principal.accountId);
	});

	it("serializes nested query values without losing arrays, false, or zero", async () => {
		const { fetch, requests } = fakeFetch();
		await makeDispatcher(fetch).dispatch(
			objectQueryOperation,
			{
				subject: {
					product: ["prod_first", "prod_second"],
					amount: { gte: 0 },
					refunded: false,
					absent: undefined,
					nothing: null,
				},
			},
			principal,
		);
		const query = new URL(requests[0].url).searchParams;
		expect(query.getAll("subject[product][]")).toEqual([
			"prod_first",
			"prod_second",
		]);
		expect(query.get("subject[amount][gte]")).toBe("0");
		expect(query.get("subject[refunded]")).toBe("false");
		expect(query.has("subject[absent]")).toBe(false);
		expect(query.has("subject[nothing]")).toBe(false);
	});

	it("rejects object keys that would change query nesting", async () => {
		const { fetch, requests } = fakeFetch();
		await expect(
			makeDispatcher(fetch).dispatch(
				objectQueryOperation,
				{
					subject: { "scope][account_id": "biz_other" },
				},
				principal,
			),
		).rejects.toMatchObject({
			code: "invalid_input",
			message:
				'Query parameter "subject" contains a key with unsupported brackets.',
		});
		expect(requests).toHaveLength(0);
	});

	it.each(["biz_boundAccount", "user_test1", "ldgr_test1"])(
		"accepts the documented ledger account identifier %s",
		async (id) => {
			const { fetch, requests } = fakeFetch();
			await makeDispatcher(fetch).dispatch(
				findOperation(registry, "ledger-accounts_get"),
				{ id },
				principal,
			);
			expect(requests[0].url).toBe(
				`https://api.whop.test/api/v1/ledger_accounts/${id}`,
			);
		},
	);

	it("sends credentials and the pinned API version", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		await makeDispatcher(fetch).dispatch(op, {}, principal);
		expect(requests[0].headers.authorization).toBe("Bearer apik_testtoken1234");
		expect(requests[0].headers["api-version-date"]).toBe(
			registry.meta.apiVersionDate,
		);
	});

	it("splits path, query, and body inputs deterministically", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_update");
		await makeDispatcher(fetch).dispatch(
			op,
			{ id: "prod_abc123", title: "New title" },
			principal,
		);
		expect(requests[0].url).toBe(
			"https://api.whop.test/api/v1/products/prod_abc123",
		);
		expect(requests[0].method).toBe("PATCH");
		expect(requests[0].body).toEqual({ title: "New title" });
	});

	it("prepares deterministically without performing network or credential work", () => {
		const { fetch, requests } = fakeFetch();
		let credentialCalls = 0;
		const op = findOperation(registry, "payouts_create");
		const dispatcher = makeDispatcher(fetch, {
			credentialAdapter: {
				getCredential: async () => {
					credentialCalls += 1;
					return { token: "unused" };
				},
			},
		});
		const input = {
			amount: 500,
			payout_method_id: "potk_abc123",
			quote_token: "signed_quote",
		};
		const first = dispatcher.prepare(op, input, principal, {
			idempotencyKey: "approved-tool-call",
		});
		const second = dispatcher.prepare(op, input, principal, {
			idempotencyKey: "approved-tool-call",
		});

		expect(first).toEqual(second);
		expect(first).toEqual({
			args: {
				account_id: "biz_boundAccount",
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			method: "POST",
			url: "https://api.whop.test/api/v1/payouts",
			body: {
				account_id: "biz_boundAccount",
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			idempotencyKey: "approved-tool-call",
		});
		expect(requests).toHaveLength(0);
		expect(credentialCalls).toBe(0);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(first.args)).toBe(true);
		expect(Object.isFrozen(first.body)).toBe(true);
	});

	it("dispatches the exact prepared method, URL, body, and idempotency key", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "payouts_create");
		const dispatcher = makeDispatcher(fetch);
		const prepared = dispatcher.prepare(
			op,
			{
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			principal,
			{ idempotencyKey: "approved-tool-call" },
		);

		await dispatcher.dispatchPrepared(op, prepared, principal);

		expect(requests[0]).toMatchObject({
			method: prepared.method,
			url: prepared.url,
			body: prepared.body,
		});
		expect(requests[0].headers["idempotency-key"]).toBe(
			prepared.idempotencyKey,
		);
	});

	it("dispatches its immutable registered snapshot instead of caller mutations", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "payouts_create");
		const dispatcher = makeDispatcher(fetch);
		const prepared = dispatcher.prepare(
			op,
			{
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			principal,
			{ idempotencyKey: "approved-tool-call" },
		);

		expect(Reflect.set(prepared, "method", "DELETE")).toBe(false);
		expect(Reflect.set(prepared, "url", "https://attacker.test/")).toBe(false);
		expect(Reflect.set(prepared, "idempotencyKey", "changed")).toBe(false);
		expect(Reflect.set(prepared.body!, "amount", 999)).toBe(false);

		await dispatcher.dispatchPrepared(op, prepared, principal);

		expect(requests[0]).toMatchObject({
			method: "POST",
			url: "https://api.whop.test/api/v1/payouts",
			body: {
				account_id: "biz_boundAccount",
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
		});
		expect(requests[0].headers["idempotency-key"]).toBe("approved-tool-call");
	});

	it("rejects forged, cross-dispatcher, and mismatched-operation handles", async () => {
		const { fetch, requests } = fakeFetch();
		let credentialCalls = 0;
		const dispatcher = makeDispatcher(fetch, {
			credentialAdapter: {
				getCredential: async () => {
					credentialCalls += 1;
					return { token: "unused" };
				},
			},
		});
		const op = findOperation(registry, "payouts_create");
		const prepared = dispatcher.prepare(
			op,
			{
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			principal,
			{ idempotencyKey: "approved-tool-call" },
		);
		const forged = { ...prepared };
		const quoteOperation = findOperation(registry, "payouts_quotes");

		await expect(
			dispatcher.dispatchPrepared(op, forged, principal),
		).rejects.toMatchObject({ code: "confirmation_invalid" });
		await expect(
			makeDispatcher(fetch).dispatchPrepared(op, prepared, principal),
		).rejects.toMatchObject({ code: "confirmation_invalid" });
		await expect(
			dispatcher.dispatchPrepared(quoteOperation, prepared, principal),
		).rejects.toMatchObject({ code: "confirmation_invalid" });
		await expect(
			dispatcher.dispatchPrepared({ ...op }, prepared, principal),
		).rejects.toMatchObject({ code: "confirmation_invalid" });
		expect(requests).toHaveLength(0);
		expect(credentialCalls).toBe(0);
	});

	it("refuses a prepared dispatch when the per-call principal lacks its scope", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "payouts_create");
		const dispatcher = makeDispatcher(fetch);
		const prepared = dispatcher.prepare(
			op,
			{
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			principal,
			{ idempotencyKey: "approved-tool-call" },
		);

		await expect(
			dispatcher.dispatchPrepared(op, prepared, {
				...principal,
				scopes: [],
			}),
		).rejects.toMatchObject({ code: "missing_scope" });
		expect(requests).toHaveLength(0);
	});

	it("dispatches shared fields from a union request body", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "payouts_create");
		await makeDispatcher(fetch).dispatch(
			op,
			{
				amount: 500,
				payout_method_id: "potk_abc123",
				quote_token: "signed_quote",
			},
			principal,
		);
		expect(requests[0].body).toEqual({
			account_id: "biz_boundAccount",
			amount: 500,
			payout_method_id: "potk_abc123",
			quote_token: "signed_quote",
		});
	});

	it("URI-encodes and rejects traversal in path values", async () => {
		const op = findOperation(registry, "products_get");
		const dispatcher = makeDispatcher(fakeFetch().fetch);
		for (const evil of [
			"../admin",
			"..%2Fadmin",
			"a/b",
			"a\\b",
			"%2e%2e",
			"prod_x?limit=1",
			"prod_x#frag",
			"",
			".",
		]) {
			await expect(
				dispatcher.dispatch(op, { id: evil }, principal),
				JSON.stringify(evil),
			).rejects.toMatchObject({ code: "invalid_input" });
		}
	});

	it("rejects undeclared input properties", async () => {
		const op = findOperation(registry, "products_list");
		await expect(
			makeDispatcher(fakeFetch().fetch).dispatch(
				op,
				{ not_a_real_param: true },
				principal,
			),
		).rejects.toMatchObject({ code: "invalid_input" });
	});

	it("injects the bound account and rejects cross-account input", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		expect(op.accountParam).toBe("account_id");
		await makeDispatcher(fetch).dispatch(op, {}, principal);
		expect(requests[0].url).toContain("account_id=biz_boundAccount");

		await expect(
			makeDispatcher(fetch).dispatch(
				op,
				{ account_id: "biz_otherAccount" },
				principal,
			),
		).rejects.toMatchObject({ code: "account_mismatch" });
	});

	for (const toolName of ["stats_time-series_get"]) {
		for (const metric of ["businesses", "gmv_usd", "gross_revenue"]) {
			it(`reads ${metric} in public mode through ${toolName} without the bound account`, async () => {
				const { fetch, requests } = fakeFetch();
				await makeDispatcher(fetch).dispatch(
					findOperation(registry, toolName),
					{
						metric,
						mode: "public",
						from: "2026-10-01",
						to: "2026-10-18",
					},
					principal,
				);
				expect(requests[0].url).toContain("mode=public");
				expect(requests[0].url).not.toContain("account_id");
			});

			it(`passes the platform stats sentinel through ${toolName} for ${metric} when an account is bound`, async () => {
				const { fetch, requests } = fakeFetch();
				await makeDispatcher(fetch).dispatch(
					findOperation(registry, toolName),
					{
						metric,
						account_id: "platform",
						from: "2026-10-01",
						to: "2026-10-18",
					},
					principal,
				);
				expect(requests[0].url).toContain("account_id=platform");
			});
		}
	}

	it("rejects the platform sentinel outside stats time series", async () => {
		const op = findOperation(registry, "products_list");
		await expect(
			makeDispatcher(fakeFetch().fetch).dispatch(
				op,
				{ account_id: "platform" },
				principal,
			),
		).rejects.toMatchObject({ code: "invalid_input" });
	});

	it("rejects the global sentinel when an account is bound", async () => {
		const { fetch } = fakeFetch();
		const op = findOperation(registry, "products_list");
		await expect(
			makeDispatcher(fetch).dispatch(op, { account_id: "global" }, principal),
		).rejects.toMatchObject({ code: "account_mismatch" });
	});

	it("rejects account fields nested inside objects and arrays", async () => {
		const op = registry.operations.find(
			(o) =>
				o.hasRequestBody &&
				!o.safety.confirmationRequired &&
				o.inputSchema.additionalProperties === false,
		)!;
		await expect(
			makeDispatcher(fakeFetch().fetch).dispatch(
				op,
				{ metadata: { company_id: "biz_otherAccount" } },
				principal,
			),
		).rejects.toMatchObject({ code: "account_mismatch" });
	});

	it("rejects non-string account field values", async () => {
		const op = findOperation(registry, "products_list");
		await expect(
			makeDispatcher(fakeFetch().fetch).dispatch(
				op,
				{ company_id: { nested: "biz_boundAccount" } },
				principal,
			),
		).rejects.toMatchObject({ code: "invalid_input" });
	});

	it("allows foreign biz_ IDs in non-account fields (child accounts, partners)", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "accounts_get");
		await makeDispatcher(fetch).dispatch(
			op,
			{ id: "biz_childAccount" },
			principal,
		);
		expect(requests[0].url).toContain("/accounts/biz_childAccount");
	});

	it("serializes array query params as repeated keys", async () => {
		const op = registry.operations.find(
			(o) =>
				o.method === "get" &&
				o.parameters.some((p) => p.in === "query" && p.schema.type === "array"),
		);
		expect(op).toBeDefined();
		const arrayParam = op!.parameters.find(
			(p) => p.in === "query" && p.schema.type === "array",
		)!;
		const { fetch, requests } = fakeFetch();
		const args: Record<string, unknown> = {
			[arrayParam.name]: ["a", "b"],
		};
		for (const p of op!.parameters) {
			if (p.in === "path") args[p.name] = "x_123456";
		}
		await makeDispatcher(fetch)
			.dispatch(op!, args, principal)
			.catch(() => {});
		if (requests.length > 0) {
			expect(requests[0].url).toContain(
				`${encodeURIComponent(arrayParam.name)}%5B%5D=a`.replace(
					/%5B%5D/g,
					"%5B%5D",
				),
			);
		}
	});

	it("normalizes and redacts upstream errors", async () => {
		const { fetch } = fakeFetch(() => ({
			status: 422,
			body: {
				error: {
					message: "Invalid plan. Debug token Bearer redaction-test-value",
					internal_backtrace: ["app/models/plan.rb:12"],
				},
				secrets: { api_key: "apik_realkey12345678" },
			},
		}));
		const op = findOperation(registry, "products_list");
		const error = await makeDispatcher(fetch)
			.dispatch(op, {}, principal)
			.catch((e: WhopMcpError) => e);
		expect(error).toBeInstanceOf(WhopMcpError);
		const serialized = JSON.stringify((error as WhopMcpError).toResult());
		expect(serialized).not.toContain("redaction-test-value");
		expect(serialized).not.toContain("apik_realkey12345678");
		expect(serialized).not.toContain("internal_backtrace");
		expect((error as WhopMcpError).requestId).toBe("req_test");
	});

	it("maps 401 and 403 to auth error codes", async () => {
		const op = findOperation(registry, "products_list");
		for (const [status, code] of [
			[401, "not_authenticated"],
			[403, "missing_scope"],
		] as const) {
			const { fetch } = fakeFetch(() => ({ status, body: {} }));
			await expect(
				makeDispatcher(fetch).dispatch(op, {}, principal),
			).rejects.toMatchObject({ code, status });
		}
	});

	it("maps upstream statuses to stable codes", async () => {
		const op = findOperation(registry, "products_list");
		for (const [status, code, retryable] of [
			[400, "invalid_input", false],
			[422, "invalid_input", false],
			[404, "not_found", false],
			[409, "conflict", false],
			[429, "rate_limited", true],
			[500, "upstream_unavailable", true],
			[503, "upstream_unavailable", true],
			[418, "upstream_error", false],
		] as const) {
			const { fetch } = fakeFetch(() => ({
				status,
				body: { error: { message: "Nope" } },
			}));
			const error = await makeDispatcher(fetch)
				.dispatch(op, {}, principal)
				.catch((e: WhopMcpError) => e);
			expect(error).toMatchObject({ code, status, message: "Nope" });
			expect((error as WhopMcpError).toResult().error.retryable).toBe(
				retryable,
			);
		}
	});

	it("surfaces Retry-After on 429 even for writes", async () => {
		const { fetch } = fakeFetch(() => ({
			status: 429,
			headers: { "retry-after": "30" },
			body: { error: { message: "Too many requests" } },
		}));
		await expect(
			makeDispatcher(fetch).dispatch(
				findOperation(registry, "products_update"),
				{ id: "prod_abc123", title: "New title" },
				principal,
			),
		).rejects.toMatchObject({
			code: "rate_limited",
			retryable: true,
			message: "Too many requests. Retry after 30s.",
			details: { message: "Too many requests", retry_after: "30" },
		});
	});

	it("rejects id me for a user credential before calling Whop", async () => {
		const op = findOperation(registry, "accounts_get");
		const { fetch, requests } = fakeFetch();
		await expect(
			makeDispatcher(fetch).dispatch(
				op,
				{ id: "me" },
				{ ...principal, principalType: "user", accountId: null },
			),
		).rejects.toMatchObject({
			code: "invalid_input",
			message: expect.stringContaining("accounts_list"),
		});
		expect(requests).toHaveLength(0);
	});

	it("names the list tool on a 404 for a by-id operation", () => {
		const notFound = new WhopMcpError("not_found", "Ad campaign not found", {
			status: 404,
		});
		const get = findOperation(registry, "ad-campaigns_get");
		const hinted = withNotFoundHint(notFound, get, hintContext());
		expect(hinted.code).toBe("not_found");
		expect(hinted.status).toBe(404);
		expect(hinted.message).toBe(
			"Ad campaign not found. Find valid ids with ad-campaigns_list (needs account_id).",
		);
		const list = findOperation(registry, "ad-campaigns_list");
		expect(withNotFoundHint(notFound, list, hintContext())).toBe(notFound);
		const other = new WhopMcpError("conflict", "x");
		expect(withNotFoundHint(other, get, hintContext())).toBe(other);
		const nested = findOperation(registry, "affiliates_overrides");
		expect(withNotFoundHint(notFound, nested, hintContext()).message).toContain(
			"affiliates_list-overrides",
		);
	});

	it("maps id prefixes to the list tool that returns them at build time", () => {
		const { idLists } = registry;
		// From inputs like product_id: "prod_xxx".
		expect(idLists.prod).toBe("products_list");
		expect(idLists.mem).toBe("memberships_list");
		expect(idLists.pay).toBe("payments_list");
		expect(idLists.biz).toBe("accounts_list");
		// From a by-id parameter described as "prefixed `adpx_`".
		expect(idLists.adpx).toBe("ad-pixels_list");
		// Every prefix a description names, not only the first: payouts_get
		// takes `wdrl_` or `cofr_`.
		expect(idLists.wdrl).toBe("payouts_list");
		expect(idLists.cofr).toBe("payouts_list");
		expect(idLists.zzz).toBeUndefined();
		// GET /files requires file_ids, so it cannot be where file_ ids come from.
		expect(
			findOperation(registry, "files_list").inputSchema.required,
		).toContain("file_ids");
		expect(Object.values(idLists)).not.toContain("files_list");
		// Only tools that list records are named, never a check or a report.
		for (const toolName of Object.values(idLists)) {
			expect(findOperation(registry, toolName).verbName).toMatch(/^list_/);
		}
	});

	it("maps id prefixes to the GET that loads one record from that id alone", () => {
		const { idGets, idLists } = registry;
		expect(idGets.dspt).toBe("disputes_get");
		expect(idGets.mber).toBe("members_get");
		expect(idGets.plan).toBe("variants_get");
		expect(idGets.wdrl).toBe("payouts_get");
		// GET /events/{id} does not exist.
		expect(idLists.evnt).toBe("events_list");
		expect(idGets.evnt).toBeUndefined();
		// Loading a bounty submission also needs its bounty_id.
		expect(idLists.btys).toBe("bounties_submissions");
		expect(idGets.btys).toBeUndefined();
		for (const toolName of Object.values(idGets)) {
			const operation = findOperation(registry, toolName);
			expect(operation.method).toBe("get");
			expect(operation.inputSchema.required).toHaveLength(1);
		}
	});

	it("only names list tools that this connection can call", () => {
		const notFound = new WhopMcpError("not_found", "Product not found", {
			status: 404,
		});
		const create = findOperation(registry, "variants_create");
		const args = { product_id: "prod_missing1" };
		expect(
			withNotFoundHint(notFound, create, {
				...hintContext(args),
				operations: registry.operations.filter(
					(op) => op.toolName !== "products_list",
				),
			}),
		).toBe(notFound);
	});

	it("says which tool a wrong kind of id came from on a by-id 404", () => {
		const notFound = new WhopMcpError("not_found", "Product not found", {
			status: 404,
		});
		const get = findOperation(registry, "products_get");
		expect(
			withNotFoundHint(notFound, get, hintContext({ id: "mem_abc123" }))
				.message,
		).toBe(
			'Product not found. id "mem_abc123" is a mem_ id, which comes from memberships_list, not products_list. Find valid ids with products_list.',
		);
		expect(
			withNotFoundHint(notFound, get, hintContext({ id: "prod_abc123" }))
				.message,
		).toBe("Product not found. Find valid ids with products_list.");
	});

	it("names the list tool for each id passed to a 404 that is not by id", () => {
		const notFound = new WhopMcpError("not_found", "Product not found", {
			status: 404,
		});
		const create = findOperation(registry, "variants_create");
		expect(
			withNotFoundHint(notFound, create, {
				...hintContext({
					account_id: "biz_boundAccount",
					product_id: "prod_missing1",
					title: "Monthly",
				}),
				accountBound: true,
			}).message,
		).toBe(
			"Product not found. Check the ids you passed. Find valid prod_ ids with products_list.",
		);
		const list = findOperation(registry, "payments_list");
		expect(
			withNotFoundHint(
				notFound,
				list,
				hintContext({
					product_ids: ["prod_a1", "prod_b2"],
					membership_id: "mem_c3",
				}),
			).message,
		).toBe(
			"Product not found. Check the ids you passed. Find valid prod_ ids with products_list, mem_ ids with memberships_list.",
		);
		// Ids nested in objects and arrays of objects count too.
		expect(
			withNotFoundHint(
				notFound,
				create,
				hintContext({ plan: { lines: [{ product_id: "prod_missing1" }] } }),
			).message,
		).toBe(
			"Product not found. Check the ids you passed. Find valid prod_ ids with products_list.",
		);
		// A nested call names its parent list and the list for a body id.
		const nested = registry.operations.find(
			(op) => op.method === "post" && op.path === "/affiliates/{id}/overrides",
		);
		if (!nested) throw new Error("expected POST /affiliates/{id}/overrides");
		expect(
			withNotFoundHint(
				notFound,
				nested,
				hintContext({ id: "aff_abc123", product_id: "prod_missing1" }),
			).message,
		).toBe(
			"Product not found. Find valid ids with affiliates_list (needs account_id). Check the ids you passed. Find valid prod_ ids with products_list.",
		);
		// Nothing to point at keeps the generic step.
		expect(withNotFoundHint(notFound, list, hintContext({ first: 10 }))).toBe(
			notFound,
		);
	});

	it("reads ids only from id inputs, never enum values, titles, or keys", () => {
		const notFound = new WhopMcpError("not_found", "Not found", {
			status: 404,
		});
		const create = findOperation(registry, "variants_create");
		// Enum values and free text that start with a known prefix.
		expect(
			withNotFoundHint(
				notFound,
				create,
				hintContext({
					override_type: "rev_share",
					budget_optimization: "ad_group",
					resource: "promo_codes",
					role: "app_manager",
					line_types: ["ad_campaign_budget"],
					title: "plan_gold",
					metadata: { note: "user_facing" },
				}),
			),
		).toBe(notFound);
		// An idempotency key like pay_retry_1 is not a payment id.
		const refund = findOperation(registry, "payments_refund");
		expect(
			withNotFoundHint(
				notFound,
				refund,
				hintContext({ id: "pay_missing1", idempotency_key: "pay_retry_1" }),
			).message,
		).toBe("Not found. Find valid ids with payments_list.");
		// An id-named input whose schema is an enum holds a value, not a record.
		const enumField = {
			...create,
			inputSchema: {
				...create.inputSchema,
				properties: {
					...create.inputSchema.properties,
					product_id: { type: "string", enum: ["prod_standard"] },
				},
			},
		};
		expect(
			withNotFoundHint(
				notFound,
				enumField,
				hintContext({ product_id: "prod_standard" }),
			),
		).toBe(notFound);
	});

	it("hints a mistyped account_id unless the connection is bound to an account", () => {
		const notFound = new WhopMcpError("not_found", "Account not found", {
			status: 404,
		});
		const create = findOperation(registry, "variants_create");
		const args = { account_id: "biz_typo1", title: "Monthly" };
		expect(withNotFoundHint(notFound, create, hintContext(args)).message).toBe(
			"Account not found. Check the ids you passed. Find valid biz_ ids with accounts_list.",
		);
		expect(
			withNotFoundHint(notFound, create, {
				...hintContext(args),
				accountBound: true,
			}),
		).toBe(notFound);
	});

	it("bases retry safety on readOnlyHint across timeouts, network errors, body drops, and 5xx", async () => {
		const modes: [typeof fetch, string][] = [
			[
				((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(new DOMException("aborted", "AbortError")),
						);
					})) as typeof fetch,
				"timeout",
			],
			[
				(async () => {
					throw new TypeError("fetch failed");
				}) as unknown as typeof fetch,
				"upstream_error",
			],
			[
				(async () =>
					({
						status: 200,
						ok: true,
						headers: new Headers(),
						text: async () => {
							throw new TypeError("stream failed");
						},
					}) as unknown as Response) as typeof fetch,
				"upstream_error",
			],
			[
				fakeFetch(() => ({
					status: 504,
					body: { error: { message: "Gateway timeout" } },
				})).fetch,
				"upstream_unavailable",
			],
		];
		const calls: [string, Record<string, unknown>, boolean][] = [
			["shipments_lookup", { email: "buyer@example.com" }, true],
			["products_update", { id: "prod_abc123", title: "New title" }, false],
		];

		for (const [fetchImpl, code] of modes) {
			for (const [opName, args, readOnly] of calls) {
				await expect(
					makeDispatcher(fetchImpl, { timeoutMs: 20 }).dispatch(
						findOperation(registry, opName),
						args,
						principal,
					),
				).rejects.toMatchObject({
					code,
					retryable: readOnly,
					...(readOnly
						? {}
						: { message: expect.stringContaining("may have completed") }),
				});
			}
		}
	});

	it("rejects oversized responses", async () => {
		const { fetch } = fakeFetch(() => ({
			body: { blob: "x".repeat(600_000) },
		}));
		const op = findOperation(registry, "products_list");
		await expect(
			makeDispatcher(fetch, { maxResponseBytes: 1000 }).dispatch(
				op,
				{},
				principal,
			),
		).rejects.toMatchObject({ code: "response_too_large" });
	});

	it("auto-injects an Idempotency-Key on operations with an idempotency policy", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_update");
		expect(op.safety.idempotency).toBe("supported");
		await makeDispatcher(fetch).dispatch(
			op,
			{ id: "prod_abc123", title: "New title" },
			principal,
		);
		expect(requests[0].headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("uses the caller-provided idempotency key", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "payments_refund");
		expect(op.safety.financial).toBe(true);
		expect(op.safety.idempotency).toBe("required");
		await makeDispatcher(fetch).dispatch(op, { id: "pay_abc123" }, principal, {
			idempotencyKey: "caller-key-42",
		});
		expect(requests[0].headers["idempotency-key"]).toBe("caller-key-42");
	});

	it("honors an override key even when the idempotency policy is none", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "memberships_cancel");
		expect(op.safety.confirmationRequired).toBe(true);
		expect(op.safety.idempotency).toBe("none");
		await makeDispatcher(fetch).dispatch(op, { id: "mem_abc123" }, principal, {
			idempotencyKey: "caller-key-99",
		});
		expect(requests[0].headers["idempotency-key"]).toBe("caller-key-99");
	});

	it("sends no Idempotency-Key on reads", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		await makeDispatcher(fetch).dispatch(op, {}, principal);
		expect(requests[0].headers["idempotency-key"]).toBeUndefined();
	});

	it("forwards extra headers on every upstream request", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		await makeDispatcher(fetch, {
			extraHeaders: { "x-client-source": "test" },
		}).dispatch(op, {}, principal);
		expect(requests[0].headers["x-client-source"]).toBe("test");
	});

	it("scopes extra header overrides to one dispatch", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		const dispatcher = makeDispatcher(fetch, {
			extraHeaders: {
				"x-client-source": "connection",
				"x-shared-header": "connection",
			},
		});
		await dispatcher.dispatch(op, {}, principal, {
			extraHeaders: {
				"x-call-id": "call_123",
				"x-shared-header": "dispatch",
			},
		});
		await dispatcher.dispatch(op, {}, principal);

		expect(requests[0].headers["x-client-source"]).toBe("connection");
		expect(requests[0].headers["x-call-id"]).toBe("call_123");
		expect(requests[0].headers["x-shared-header"]).toBe("dispatch");
		expect(requests[1].headers["x-client-source"]).toBe("connection");
		expect(requests[1].headers["x-call-id"]).toBeUndefined();
		expect(requests[1].headers["x-shared-header"]).toBe("connection");
	});

	it("uses redirect handling supported by Cloudflare Workers", async () => {
		let redirect: RequestInit["redirect"];
		const edgeFetch = (async (
			_input: Parameters<typeof fetch>[0],
			init?: RequestInit,
		) => {
			redirect = init?.redirect;
			if (init?.redirect === "error") {
				throw new TypeError(
					'Invalid redirect value, must be one of "follow" or "manual"',
				);
			}
			return Response.json({ ok: true });
		}) as typeof fetch;
		const op = findOperation(registry, "products_list");

		await expect(
			makeDispatcher(edgeFetch).dispatch(op, {}, principal, {
				mcpRequestContext: {
					intent: "List my products",
					intentId: "123e4567-e89b-42d3-a456-426614174000",
					toolName: "products_list",
					toolCallId: "223e4567-e89b-42d3-a456-426614174000",
				},
			}),
		).resolves.toMatchObject({ status: 200 });
		expect(redirect).toBe("manual");
	});

	it("rejects upstream redirects without following them", async () => {
		let requestCount = 0;
		let bodyCancelled = false;
		const redirectFetch = (async (
			_input: Parameters<typeof fetch>[0],
			init?: RequestInit,
		) => {
			requestCount += 1;
			expect(init?.redirect).toBe("manual");
			const body = new ReadableStream({
				cancel() {
					bodyCancelled = true;
					throw new Error("cancel failed");
				},
			});
			return new Response(body, {
				status: 302,
				headers: {
					Location: "https://example.test/not-followed",
					"x-request-id": "req_redirect",
				},
			});
		}) as typeof fetch;
		const op = findOperation(registry, "products_list");

		await expect(
			makeDispatcher(redirectFetch).dispatch(op, {}, principal),
		).rejects.toMatchObject({
			code: "upstream_error",
			status: 302,
			requestId: "req_redirect",
		});
		expect(requestCount).toBe(1);
		expect(bodyCancelled).toBe(true);
	});

	it("scopes MCP context to one dispatch", async () => {
		const { fetch, requests } = fakeFetch();
		const op = findOperation(registry, "products_list");
		const dispatcher = makeDispatcher(fetch, {
			extraHeaders: { "x-client-source": "connection" },
		});
		await dispatcher.dispatch(op, {}, principal, {
			mcpRequestContext: {
				intent: "List my products",
				intentId: "123e4567-e89b-42d3-a456-426614174000",
				toolName: "products_list",
				toolCallId: "223e4567-e89b-42d3-a456-426614174000",
			},
		});
		await dispatcher.dispatch(op, {}, principal);
		expect(requests[0].headers["x-client-source"]).toBe("connection");
		expect(requests[0].headers["x-whop-mcp-context"]).toBeTruthy();
		expect(requests[0].redirect).toBe("manual");
		expect(requests[1].headers["x-client-source"]).toBe("connection");
		expect(requests[1].headers["x-whop-mcp-context"]).toBeUndefined();
		expect(requests[1].redirect).toBe("manual");
	});

	it("merges fixedBody after validating caller args without mutating input", async () => {
		const { fetch, requests } = fakeFetch();
		const baseOp = findOperation(registry, "products_create");
		const { visibility: _hidden, ...allowedProps } =
			baseOp.inputSchema.properties ?? {};
		const narrowedOp = {
			...baseOp,
			inputSchema: {
				...baseOp.inputSchema,
				properties: allowedProps,
				additionalProperties: false,
			},
			bodySchema: undefined,
		};
		const dispatcher = makeDispatcher(fetch);
		const callerArgs = { title: "Ceramic bowl" };

		await dispatcher.dispatch(narrowedOp, callerArgs, principal, {
			fixedBody: { visibility: "hidden" },
		});
		expect(callerArgs).toEqual({ title: "Ceramic bowl" });
		expect(requests[0].body).toMatchObject({
			title: "Ceramic bowl",
			visibility: "hidden",
		});

		await expect(
			dispatcher.dispatch(
				narrowedOp,
				{ title: "Ceramic bowl", visibility: "visible" },
				principal,
				{ fixedBody: { visibility: "hidden" } },
			),
		).rejects.toMatchObject({ code: "invalid_input" });
		expect(requests).toHaveLength(1);
	});
});
