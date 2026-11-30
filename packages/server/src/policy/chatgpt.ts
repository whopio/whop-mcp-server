import chatgptTools from "./chatgpt-tools.json" with { type: "json" };

/**
 * Operations the ChatGPT route serves, keyed "METHOD /path" -> description.
 * OpenAI reviews each tool by name and description, so any operation absent
 * from chatgpt-tools.json is excluded from the ChatGPT route.
 */
export const CHATGPT_TOOLS: Readonly<Partial<Record<string, string>>> =
	chatgptTools;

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
}

const DOMAIN_SAVED_CARD: ChatgptRemovedInput = {
	path: ["registration", "payment_method_id"],
	instead:
		"The person pays on Whop's payment page, at the registration.purchase_url link this tool returns.",
};

/**
 * Per-operation inputs removed on the ChatGPT route. A domain is paid for on
 * Whop's payment page, never by charging a saved card from a chat.
 */
export const CHATGPT_REMOVED_INPUTS: Readonly<
	Partial<Record<string, readonly ChatgptRemovedInput[]>>
> = {
	"POST /domains": [DOMAIN_SAVED_CARD],
	"PATCH /domains/{id}": [DOMAIN_SAVED_CARD],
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
	"POST /invoices/{id}/generate_pdf",
	"POST /members/{member_id}/notes",
	"POST /products",
	"POST /variants",
	"POST /waitlist_entries",
]);

/**
 * OpenAPI tags whose writes act on public storefronts, external ad networks,
 * public checkout links, apps, or domains. On the ChatGPT route every write in
 * these tags carries `openWorldHint: true` so sibling operations cannot drift.
 */
export const CHATGPT_OPEN_WORLD_TAGS: ReadonlySet<string> = new Set([
	"Accounts",
	"Ad Campaigns",
	"Ad Groups",
	"Ads",
	"Apps",
	"Checkout Configurations",
	"Domains",
	"Products",
	"Variants",
]);

/**
 * Individual writes outside `CHATGPT_OPEN_WORLD_TAGS` that publish externally.
 */
export const CHATGPT_OPEN_WORLD_OPERATIONS: ReadonlySet<string> = new Set([
	"POST /app_builds/{id}/promote",
]);
