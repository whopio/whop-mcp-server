import {
	CREATE_SHIPMENT_FOR_PAYMENT,
	type PinnedServer,
	RETRACK_SHIPMENT,
} from "./pins.ts";
import chatgptTools from "./chatgpt-tools.json" with { type: "json" };

/**
 * Operations the ChatGPT route serves, keyed "METHOD /path" -> description.
 * OpenAI reviews each tool by name and description, so any operation absent
 * from chatgpt-tools.json is excluded from the ChatGPT route.
 */
export const CHATGPT_TOOLS: Readonly<Partial<Record<string, string>>> =
	chatgptTools;

// OpenAI reviewed these tools at API version 2026-12-01, so the ChatGPT server sends that version. An OpenAI resubmission moves it.
export const CHATGPT_SERVER: PinnedServer = {
	apiVersionDate: "2026-12-01",
	operations: {
		"GET /stats/{metric}/time_series": {
			path: "/stats/time_series",
			verbName: "list_time_series_metrics",
			title: "List time series metrics",
		},
		"POST /shipments": CREATE_SHIPMENT_FOR_PAYMENT,
		"PATCH /shipments/{id}": RETRACK_SHIPMENT,
		"GET /stats/{metric}/reports": {
			path: "/stats/reports",
			verbName: "list_stats_reports",
			title: "List stats reports",
		},
	},
};

/**
 * The ChatGPT surface drops anything flagged financial or credential, so a
 * newly flagged operation stays off even if listed in chatgpt-tools.json until
 * explicitly allowed here.
 */
export const CHATGPT_FLAGGED_KEEP: ReadonlySet<string> = new Set([
	"POST /domains",
	"PATCH /domains/{id}",
]);

export interface ChatgptRemovedInput {
	path: readonly string[];
	instead: string;
	/** Replaces the description of the object that held the input, when it names the input. */
	parentDescription?: string;
}

const DOMAIN_REMOVED_INPUTS: readonly ChatgptRemovedInput[] = [
	{
		path: ["registration", "payment_method_id"],
		instead:
			"The person pays on Whop's payment page, at the registration.purchase_url link this tool returns.",
	},
	{
		path: ["registration", "auth_code"],
		instead:
			"The person enters the transfer code themselves in their Whop dashboard.",
		parentDescription:
			"Buy the domain through Whop, then renew it every year and let Whop run its DNS. Pass `null` to release an unpaid or failed purchase, or to cancel a transfer while its current registrar can still stop it.",
	},
	{
		path: ["transfer"],
		instead:
			"The person moves a domain out in their Whop dashboard, where its transfer code is shown.",
	},
];

/**
 * Per-operation inputs removed on the ChatGPT route: anything that charges a
 * saved card, takes or produces a secret, or changes automatic refunds. The
 * person does those on Whop instead.
 */
export const CHATGPT_REMOVED_INPUTS: Readonly<
	Partial<Record<string, readonly ChatgptRemovedInput[]>>
> = {
	"POST /domains": DOMAIN_REMOVED_INPUTS,
	"PATCH /domains/{id}": DOMAIN_REMOVED_INPUTS,
	"PATCH /accounts/{id}": [
		{
			path: ["payment_controls"],
			instead:
				"The person changes automatic refund settings themselves in their Whop dashboard.",
		},
	],
};

/**
 * Purely additive writes on the ChatGPT route that stay `destructiveHint: false`.
 * OpenAI allows `destructiveHint: false` only for additive writes with no
 * destructive or irreversible effect, so every other write defaults fail-safe
 * to `destructiveHint: true` (including every PATCH, DELETE, and any newly
 * added write until explicitly reviewed here).
 */
export const CHATGPT_ADDITIVE_WRITES: ReadonlySet<string> = new Set([
	"POST /ad_campaigns",
	"POST /ad_campaigns/{id}/duplicate",
	"POST /app_builds",
	"POST /apps",
	"POST /audiences",
	"POST /audiences/{id}/add_people",
	"POST /channel_members",
	"POST /channels",
	"POST /channels/{id}/pin",
	"POST /checkout_configurations",
	"POST /domains/{id}/check",
	"POST /exports",
	"POST /files",
	"POST /files/{id}/complete",
	"POST /invoices/{id}/generate_pdf",
	"POST /members/{member_id}/notes",
	"POST /products",
	"POST /variants",
	"POST /waitlist_entries",
]);

/**
 * OpenAPI tags whose writes act on public storefronts, external ad networks,
 * public checkout links, apps, domains, codes that customers redeem, or cases
 * that card networks and customers see. On the ChatGPT route every write in
 * these tags carries `openWorldHint: true` so sibling operations cannot drift.
 */
export const CHATGPT_OPEN_WORLD_TAGS: ReadonlySet<string> = new Set([
	"Accounts",
	"Ad Campaigns",
	"Ad Groups",
	"Ads",
	"Apps",
	"Checkout Configurations",
	"Disputes",
	"Domains",
	"Products",
	"Promo Codes",
	"Resolution Center Cases",
	"Variants",
]);

/**
 * Individual writes outside `CHATGPT_OPEN_WORLD_TAGS` that publish externally
 * or create a link another person can claim.
 */
export const CHATGPT_OPEN_WORLD_OPERATIONS: ReadonlySet<string> = new Set([
	"POST /app_builds/{id}/promote",
	"POST /memberships/{id}/transfer",
	"POST /recommended_actions/{id}/execute",
]);
