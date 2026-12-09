import { describe, expect, it } from "vitest";
import {
	renderResult,
	shapeResponse,
	takeShapeOptions,
} from "../src/runtime/response-shape.ts";
import { buildRealRegistry, findOperation } from "./helpers.ts";

const registry = buildRealRegistry();

const money = (amount: string, currency = "usd") => ({
	amount,
	currency,
	decimals: 2,
	display_decimals: 2,
});
const url = (name: string) => `https://assets.whop.com/${name}.png`;
const user = (n: number) => ({
	id: `user_${n}A1b2C3d4`,
	name: `Buyer ${n}`,
	username: `buyer${n}`,
	badges: [],
	profile_picture: { url: url(`pfp-${n}`) },
});
const file = (n: number) => ({
	id: `file_${n}`,
	blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
	content_type: "image/png",
	filename: "icon.png",
	height: 512,
	width: 512,
	object: "file",
	size: 20480,
	upload_status: "ready",
	upload_headers: {},
	multipart_upload_urls: [],
	url: url(`file-${n}`),
	optimized_url: url(`file-${n}-opt`),
	visibility: "public",
	removed_by_moderation: false,
});

const payment = (n: number) => ({
	id: `pay_${n}Xk29dLm`,
	status: "failed",
	substatus: "open",
	retryable: true,
	created_at: "2026-11-20T10:11:12.000Z",
	paid_at: null,
	updated_at: "2026-11-20T10:12:00.000Z",
	currency: "usd",
	total: money("24278"),
	usd_total: money("24278"),
	subtotal: money("24278"),
	amount_after_fees: money("0"),
	amount_charged: money("24278"),
	refunded_amount: money("0"),
	tax: {
		amount: money("0"),
		charged_amount: money("0"),
		presentment_amount: money("0"),
		refunded_amount: money("0"),
		behavior: null,
		breakdown: [],
	},
	presentment_total: money("24278"),
	presentment_refunded_amount: money("0"),
	billing_reason: "subscription_cycle",
	decline_code: "insufficient_funds",
	failure_message: "Your card has insufficient funds.",
	product_id: "prod_Abc123",
	variant_id: "plan_Abc123",
	membership_id: `mem_${n}Zy`,
	member_id: `mber_${n}Qw`,
	account_id: "biz_Txz39qCXYXrT2y",
	promo_code_id: null,
	customer_email: `buyer${n}@example.com`,
	customer_phone: "+15555550100",
	ip_address: "203.0.113.7",
	user_agent:
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
	client_secret: null,
	billing_address: {
		name: `Buyer ${n}`,
		line1: "1 Example St",
		line2: null,
		city: "Springfield",
		state: "IL",
		postal_code: "62701",
		country: "US",
	},
	shipping_address: null,
	checkout_surface: "embedded",
	checkout_origin: "https://whop.com",
	wuid: "wuid_123",
	risk_score: 12,
	risk_signals: { velocity: "low", country_mismatch: false },
	verification_checks: {
		address_line1: "pass",
		zip_code: "pass",
		card_security_code: "pass",
		card_holder_name: null,
		arn: null,
		authorization_code: null,
	},
	payment_rule_matches: [],
	holds: [],
	metadata: {},
	line_items: [
		{
			id: "li_1",
			label: "Pro plan",
			product_id: "prod_Abc123",
			product_title: "Pro",
			variant_id: "plan_Abc123",
			variant_title: null,
			sku: null,
			quantity: 1,
			subtotal: money("24278"),
			discount_amount: money("0"),
		},
	],
	payment_instrument: {
		display_name: "Visa ending 4242",
		payment_method_type: "card",
		installment_count: null,
		card: {
			brand: "visa",
			last4: "4242",
			exp_month: 4,
			exp_year: 2029,
			issuer_identification_number: "424242",
			network_transaction_id: "123456789012345",
		},
		crypto: null,
		icons: {
			card: Object.fromEntries(
				Array.from({ length: 8 }, (_, i) => [`size_${i}`, url(`card-${i}`)]),
			),
			square: Object.fromEntries(
				Array.from({ length: 8 }, (_, i) => [`size_${i}`, url(`sq-${i}`)]),
			),
		},
	},
	user: user(n),
});

const methods = Array.from({ length: 130 }, (_, i) => `method_${i}`);

const FIXTURES: Record<
	string,
	{ tool: string; body: unknown; keep: string[]; gone: string[]; item: number }
> = {
	payments: {
		tool: "payments_list",
		item: 3,
		body: {
			data: [1, 2, 3].map(payment),
			page_info: {
				end_cursor: "cursor-abc",
				has_next_page: true,
				has_previous_page: false,
				start_cursor: "cursor-start",
				total_count: null,
			},
		},
		keep: [
			"id",
			"status",
			"substatus",
			"total",
			"created_at",
			"retryable",
			"customer_email",
			"billing_address",
		],
		gone: ["ip_address", "user_agent", "payment_instrument.icons"],
	},
	memberships: {
		tool: "memberships_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `mem_${n}`,
				status: "active",
				created_at: "2026-11-01T00:00:00.000Z",
				canceled_at: null,
				cancellation_reason: null,
				product_id: "prod_Abc123",
				variant_id: "plan_Abc123",
				user_id: `user_${n}`,
				member_id: `mber_${n}`,
				initial_price: money("1000"),
				renewal_price: money("1000"),
				license_key: null,
				phone_number: null,
				external_accounts: [],
				metadata: {},
				account: {
					id: "biz_1",
					title: "Acme",
					route: "acme",
					logo_url: url("logo"),
					banner_image_url: url("banner"),
				},
				product: { id: "prod_Abc123", title: "Pro", logo_url: url("prod") },
				member: {
					access_level: "customer",
					last_accessed_at: null,
					position: null,
				},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "status", "created_at", "initial_price", "product_id"],
		gone: ["account", "license_key"],
	},
	members: {
		tool: "members_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `mber_${n}`,
				status: "joined",
				email: `buyer${n}@example.com`,
				name: `Buyer ${n}`,
				display_name: `Buyer ${n}`,
				joined_at: "2026-11-01T00:00:00.000Z",
				created_at: "2026-11-01T00:00:00.000Z",
				most_recent_action: "joined",
				most_recent_action_at: "2026-11-01T00:00:00.000Z",
				usd_total_spent: money("5000"),
				phone_number: null,
				token_balance: 0,
				unsubscribe_status: null,
				buyer_account_id: null,
				metadata: {},
				user: { ...user(n), city: null, country: "US", state: null },
				last_activity: {
					id: `act_${n}`,
					channel_id: "chat_1",
					created_at: "2026-11-02T00:00:00.000Z",
					plain_content: "hello there, thanks for the help",
					type: "message",
					author: user(n),
				},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "status", "email", "joined_at", "usd_total_spent"],
		gone: ["last_activity", "user.profile_picture"],
	},
	accounts: {
		tool: "accounts_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `biz_${n}`,
				title: `Business ${n}`,
				route: `business-${n}`,
				status: "active",
				created_at: "2026-01-01T00:00:00.000Z",
				volume_l30d_usd: 1200,
				volume_usd: 9000,
				customers_l30d: 14,
				logo_url: url("logo"),
				banner_image_url: null,
				opengraph_image_url: url("og"),
				tax_collection_enabled_states: Array.from(
					{ length: 51 },
					(_, i) => `ST${i}`,
				),
				tax_identifiers: [],
				business_address: { city: "SF", country: "US", line1: "1 Main" },
				company_formation: { status: "none", documents: [], signatures: [] },
				home_preferences: ["a", "b", "c"],
				platform_credits: [],
				rewards: [],
				social_links: [{ website: "x", url: "https://x.com/acme" }],
				store_page_config: { accent_color: "#fff", layout: "grid" },
				verification: { status: "verified", kyc: { level: 2 } },
				owner: { ...user(n), badges: [{ type: "verified" }] },
				eula: { content: "x".repeat(300) },
				privacy_policy: null,
				terms_of_service: null,
				cards: null,
				trading: null,
				wallet: null,
				capabilities: { payouts: true, cards: false },
				payment_controls: { three_ds: "auto", blocked_countries: [] },
				show_joined_whops: true,
				show_reviews_dtc: true,
				show_user_directory: false,
				require_2fa: false,
				collect_vat_id: false,
				send_customer_emails: true,
				invoice_prefix: "ACME",
				statement_descriptor: "ACME",
				three_ds_level: "auto",
				description: null,
				metadata: {},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "title", "route", "status", "volume_l30d_usd"],
		gone: ["tax_collection_enabled_states", "store_page_config"],
	},
	checkout_configurations: {
		tool: "checkout-configurations_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `ch_${n}`,
				account_id: "biz_1",
				mode: "payment",
				currency: "usd",
				purchase_url: `https://whop.com/checkout/ch_${n}`,
				redirect_url: null,
				created_at: "2026-11-01T00:00:00.000Z",
				updated_at: "2026-11-01T00:00:00.000Z",
				metadata: null,
				variant: { id: "plan_1", billing_type: "one_time", currency: "usd" },
				payment_method_configuration: {
					enabled: methods,
					disabled: [],
					include_platform_defaults: true,
				},
				effective_payment_method_configuration: {
					enabled: methods,
					disabled: [],
					include_platform_defaults: true,
				},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "purchase_url", "mode", "variant"],
		gone: ["payment_method_configuration"],
	},
	products: {
		tool: "products_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `prod_${n}`,
				title: `Product ${n}`,
				route: `product-${n}`,
				visibility: "visible",
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-02T00:00:00.000Z",
				member_count: 40,
				average_review_rating: 4.8,
				published_reviews_count: 12,
				verified: true,
				headline: "Learn it",
				description: "A detailed description of the product.",
				logo_url: url("prod"),
				labels: [],
				variant_attributes: null,
				account: {
					id: "biz_1",
					title: "Acme",
					logo_url: url("logo"),
					banner_image_url: url("banner"),
					route: "acme",
				},
				gallery_images: [
					{ id: "f1", content_type: "image/png", url: url("g1") },
				],
				experiences: [
					{
						id: "exp_1",
						name: "Course",
						logo_url: url("exp"),
						app: { id: "app_1", name: "Courses", icon: file(1) },
					},
				],
				default_variant: {
					id: "plan_1",
					title: null,
					billing_type: "one_time",
					billing_period: null,
					expiration_days: null,
					trial_period_days: null,
					initial_price: money("1000"),
					renewal_price: money("0"),
					unlimited_stock: true,
					visibility: "visible",
				},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "title", "default_variant", "visibility"],
		gone: ["account", "gallery_images", "logo_url"],
	},
	channels: {
		tool: "channels_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `chat_${n}`,
				kind: "support",
				name: null,
				account_id: "biz_1",
				experience_id: null,
				last_message_at: "2026-11-27T00:00:00.000Z",
				last_message_id: "msg_1",
				created_at: "2026-11-01T00:00:00.000Z",
				updated_at: "2026-11-27T00:00:00.000Z",
				synchronized_at: "2026-11-27T00:00:00.000Z",
				deleted_at: null,
				notifications_enabled: true,
				support: {
					awaiting_reply: true,
					customer_user_id: `user_${n}`,
					last_message_by: "customer",
					resolved_at: null,
					status: "open",
				},
				icon: file(n),
				moderation: {
					ban_media: false,
					ban_urls: false,
					banned_words: [],
					who_can_post: "everyone",
					who_can_react: "everyone",
				},
				membership: {
					channel_id: `chat_${n}`,
					user_id: "user_me",
					unread: true,
					user: user(0),
				},
				members: [
					{ channel_id: `chat_${n}`, user_id: "user_me", user: user(0) },
				],
				last_message: {
					id: "msg_1",
					channel_id: `chat_${n}`,
					content: "need help with my order",
					plain_content: "need help with my order",
					created_at: "2026-11-27T00:00:00.000Z",
					message_type: "regular",
					author_user_id: `user_${n}`,
					author: user(n),
					attachments: [],
					embeds: [],
					gifs: [],
					link_previews: [],
					reaction_counts: [],
					mentioned_user_ids: [],
					pinned: false,
					edited: false,
				},
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "kind", "support", "last_message.content", "last_message_at"],
		gone: ["icon", "members", "membership"],
	},
	courses: {
		tool: "courses_list",
		item: 3,
		body: {
			data: [1, 2, 3].map((n) => ({
				id: `cors_${n}`,
				title: `Course ${n}`,
				tagline: null,
				visibility: "visible",
				chapters_count: 4,
				total_lessons_count: 20,
				total_duration_seconds: 3600,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-02T00:00:00.000Z",
				experience: { id: "exp_1" },
				cover_image: url("cover"),
				thumbnail: {
					id: "file_1",
					content_type: "image/png",
					filename: "thumb.png",
					source_url: `https://whop-uploads.s3.amazonaws.com/${n}/thumb.png?X-Amz-Credential=AKIAEXAMPLEKEY%2F20261128%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=${"a".repeat(64)}`,
					optimized_url: url("thumb"),
				},
				lesson_unlock_days: [0, 0, 0],
				certificate_after_completion_enabled: false,
				require_completing_lessons_in_order: false,
			})),
			page_info: { end_cursor: null, has_next_page: false },
		},
		keep: ["id", "title", "chapters_count", "total_lessons_count"],
		gone: ["thumbnail", "cover_image"],
	},
};

function pick(record: unknown, path: string): unknown {
	return path
		.split(".")
		.reduce<unknown>(
			(value, key) => (value as Record<string, unknown> | undefined)?.[key],
			record,
		);
}

const withoutNulls = (value: unknown): unknown =>
	JSON.parse(JSON.stringify(value), (_key, entry) =>
		entry === null ? undefined : entry,
	);

describe("lean MCP responses", () => {
	const table: Record<string, { before: number; after: number }> = {};

	for (const [resource, fixture] of Object.entries(FIXTURES)) {
		it(`${resource}: at least halves the response and keeps what agents need`, () => {
			const operation = findOperation(registry, fixture.tool);
			expect(operation.responseOmit?.length).toBeGreaterThan(0);

			const before = JSON.stringify(fixture.body, null, 2).length;
			const result = shapeResponse(operation, fixture.body, {});
			const after = renderResult(result).length;
			table[resource] = { before, after };
			expect(after).toBeLessThanOrEqual(before / 2);

			const records = (
				(result as { body: { data: unknown[] } }).body.data as unknown[]
			).slice(0, fixture.item);
			const originals = (fixture.body as { data: unknown[] }).data;
			records.forEach((record, i) => {
				for (const path of fixture.keep) {
					expect(pick(record, path), `${path} kept`).toEqual(
						pick(withoutNulls(originals[i]), path),
					);
				}
				for (const path of fixture.gone) {
					expect(pick(record, path), `${path} dropped`).toBeUndefined();
				}
			});
		});
	}

	it("prints the size table", () => {
		console.table(table);
	});

	it("leaves every field in with verbose and does not mutate the input", () => {
		const operation = findOperation(registry, "payments_list");
		const body = FIXTURES.payments!.body;
		const snapshot = JSON.stringify(body);
		const result = shapeResponse(operation, body, { verbose: true });
		const data = (result as { body: { data: Record<string, unknown>[] } }).body
			.data;
		expect(data[0]!.billing_address).toBeDefined();
		expect(data[0]!.paid_at).toBeNull();
		expect(JSON.stringify(body)).toBe(snapshot);
	});

	it("picks only the requested fields plus id", () => {
		const operation = findOperation(registry, "payments_list");
		const result = shapeResponse(operation, FIXTURES.payments!.body, {
			fields: ["status", "ip_address"],
		}) as { body: { data: Record<string, unknown>[] } };
		expect(Object.keys(result.body.data[0]!).sort()).toEqual([
			"id",
			"ip_address",
			"status",
		]);
	});

	it("names the omitted fields and the next cursor after the JSON", () => {
		const operation = findOperation(registry, "payments_list");
		const text = renderResult(
			shapeResponse(operation, FIXTURES.payments!.body, {}),
		);
		expect(text).toContain("fields omitted (");
		expect(text).toContain("verbose: true");
		expect(text).toContain('More results: call again with after: "cursor-abc"');
		expect(text).not.toContain("\n  ");
	});

	it("adds the cursor hint to lists without a shape and shapes single records", () => {
		const unshaped = registry.operations.find(
			(op) =>
				!op.responseOmit && op.method === "get" && op.path === "/promo_codes",
		)!;
		const body = {
			data: [{ id: "promo_1", note: null }],
			page_info: { has_next_page: true, end_cursor: "c2" },
		};
		const result = shapeResponse(unshaped, body, {});
		expect(renderResult(result)).toContain('after: "c2"');
		expect(renderResult(result)).toContain('"note":null');

		const get = findOperation(registry, "payments_get");
		const single = shapeResponse(get, payment(1), {}) as {
			body: Record<string, unknown>;
		};
		expect(single.body.ip_address).toBeUndefined();
		expect(single.body.status).toBe("failed");
	});

	it("strips verbose and fields before the request is built", () => {
		const operation = findOperation(registry, "payments_list");
		const args: Record<string, unknown> = {
			verbose: true,
			fields: ["status"],
			first: 5,
		};
		expect(takeShapeOptions(operation, args)).toEqual({
			verbose: true,
			fields: ["status"],
		});
		expect(args).toEqual({ first: 5 });
	});
});

describe("empty lists", () => {
	it("keeps data and page_info as the API sent them", () => {
		const body = {
			data: [],
			page_info: { has_next_page: false, metadata: {} },
		};
		const result = shapeResponse(
			findOperation(registry, "payments_list"),
			body,
			{},
		) as { body: unknown };
		expect(result.body).toEqual(body);
	});
});
