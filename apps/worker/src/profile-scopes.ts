import {
	CHATGPT_SERVER,
	isReadNamedScope as isReadOnlyScope,
	listedOnSurface,
	operationInSurface,
	pinnedOperations,
	type OperationDef,
} from "@whop/mcp-server";

// Vendored from developer-platform/packages/cli/src/auth/scopes.ts — the
// vetted user-grantable scope list for Whop's OAuth apps. Keep in sync when
// that file changes; requesting a name the OAuth server doesn't recognize
// fails the whole login with invalid_scope.
export const WHOP_SCOPES = [
	"access_pass:basic:read",
	"access_pass:create",
	"access_pass:delete",
	"access_pass:stats:read",
	"access_pass:update",
	"ad_campaign:basic:read",
	"ad_campaign:create",
	"ad_campaign:update",
	"ad_pixel:manage",
	"affiliate:basic:read",
	"affiliate:create",
	"affiliate:update",
	"ai_chat:create",
	"ai_chat:delete",
	"ai_chat:read",
	"ai_chat:update",
	"ai_prompt:create",
	"article:create",
	"article:delete",
	"article:read",
	"article:update",
	"audience:basic:read",
	"audience:update",
	"automation:manage",
	"automation:read",
	"automation:write",
	"bounty:basic:read",
	"bounty:create",
	"bounty:submission:create",
	"bounty:submission:delete",
	"bounty:update",
	"chat:message:create",
	"chat:moderate",
	"chat:read",
	"checkout_configuration:basic:read",
	"checkout_configuration:create",
	"checkout_configuration:delete",
	"company:authorized_user:email:read",
	"company:authorized_user:read",
	"company:balance:export",
	"company:balance:read",
	"company:basic:read",
	"company:create",
	"company:delete",
	"company:log:read",
	"company:manage_checkout",
	"company:update",
	"company_token_transaction:create",
	"company_token_transaction:read",
	"course_analytics:read",
	"course_lesson_interaction:read",
	"courses:read",
	"courses:update",
	"crypto_wallet:swap",
	"crypto_wallet:trade:read",
	"custom_emoji:update",
	"developer:basic:read",
	"developer:create_app",
	"developer:logs:read",
	"developer:manage_builds",
	"developer:update_app",
	"dms:channel:manage",
	"dms:message:manage",
	"dms:read",
	"domain:manage",
	"domain:read",
	"email:manage",
	"email:read",
	"email:send",
	"email",
	"event:create",
	"experience:attach",
	"experience:create",
	"experience:delete",
	"experience:detach",
	"experience:hidden_experience:read",
	"experience:update",
	"experiment:manage",
	"experiment:read",
	"forum:moderate",
	"forum:post:create",
	"forum:read",
	"global:read",
	"identity:read",
	"identity:write",
	"identity_token:create",
	"incorporation:read",
	"incorporation:write",
	"invoice:basic:read",
	"invoice:create",
	"invoice:update",
	"lead:basic:read",
	"lead:manage",
	"livestream:chat:read",
	"livestream:chat:write",
	"livestream:create",
	"livestream:delete",
	"livestream:manage_recording",
	"livestream:moderate",
	"media:generate",
	"media:read",
	"member:basic:read",
	"member:email:read",
	"member:journey:read",
	"member:manage",
	"member:moderate",
	"member:payment_methods:manage",
	"member:payment_methods:read",
	"member:phone:read",
	"member:stats:read",
	"membership:cancel",
	"membership:resync_access",
	"membership:update",
	"notification:create",
	"openid",
	"partner:basic:read",
	"partner:create",
	"partner:deal_participants:update",
	"partner:fees:update",
	"partner:handoff",
	"partner:referral_request:accept",
	"partner:referral_request:cancel",
	"partner:referral_request:create",
	"partner:referral_request:decline",
	"partner:referral_request:read",
	"partner:referral_request:update",
	"payment:basic:read",
	"payment:charge",
	"payment:dispute",
	"payment:dispute:read",
	"payment:dispute_alert:read",
	"payment:manage",
	"payment:resolution_center",
	"payment:resolution_center_case:manage",
	"payment:resolution_center_case:read",
	"payment:setup_intent:read",
	"payout:account:read",
	"payout:account:update",
	"payout:create_destination",
	"payout:delete_destination",
	"payout:destination:read",
	"payout:transfer:export",
	"payout:transfer:read",
	"payout:transfer_funds",
	"payout:update_destination",
	"payout:withdraw_funds",
	"payout:withdrawal:read",
	"plan:basic:export",
	"plan:basic:read",
	"plan:create",
	"plan:delete",
	"plan:stats:export",
	"plan:stats:read",
	"plan:update",
	"plan:waitlist:export",
	"plan:waitlist:manage",
	"plan:waitlist:read",
	"profile",
	"promo_code:basic:export",
	"promo_code:basic:read",
	"promo_code:create",
	"promo_code:delete",
	"promo_code:update",
	"shipment:basic:read",
	"shipment:create",
	"social_account:create",
	"social_account:delete",
	"social_account:read",
	"social_link:update",
	"stats:read",
	"support_chat:create",
	"support_chat:message:create",
	"support_chat:read",
	"tracking_link:basic:export",
	"tracking_link:basic:read",
	"tracking_link:create",
	"tracking_link:delete",
	"tracking_link:stats:export",
	"tracking_link:stats:read",
	"tracking_link:update",
	"user:balance:read",
	"user:notifications:read",
	"user:notifications:update",
	"user:profile:update",
	"review:delete",
	"waitlist_entry:read",
	"waitlist_entry:create",
	"waitlist_entry:cancel",
] as const;

// No email: userinfo's email is never consumed, so it is never requested.
const IDENTITY_SCOPES = ["openid", "profile"];

const GRANTABLE = new Set<string>(WHOP_SCOPES);

interface ScopedOperation {
	profiles: string[];
	scopes: string[];
	method: string;
	safety: { financial: boolean; credential: boolean };
}

function isReadNamedScope(scope: string): boolean {
	return isReadOnlyScope(scope) || IDENTITY_SCOPES.includes(scope);
}

/**
 * Defense in depth against safety.yml drift: these financial/credential
 * capabilities are never requested for a non-admin credential, regardless of
 * how the registry classifies the operations that use them. A misclassified
 * row in metadata can hide or break a tool, but it can never silently put
 * money-moving or key-minting power on a read_only or standard token.
 */
const NON_ADMIN_SCOPE_DENYLIST = new Set([
	"payment:charge",
	"payment:manage",
	"payment:dispute",
	"payment:resolution_center",
	"payout:withdraw_funds",
	"payout:transfer_funds",
	"payout:create_destination",
	"payout:delete_destination",
	"payout:update_destination",
	"payout:account:update",
	"member:payment_methods:manage",
	"company_token_transaction:create",
	"crypto_wallet:swap",
	"media:generate",
	"company:update_child_fees",
	"partner:handoff",
	"developer:manage_api_key",
	"developer:manage_webhook",
	"identity_token:create",
	"ad_pixel:manage",
	"automation:manage",
	"email:manage",
	"email:send",
	"domain:manage",
]);

/**
 * Maps an MCP permission profile to the Whop OAuth scopes the worker requests
 * at the upstream authorize step. The downstream Whop token is bounded by the
 * profile even if tool filtering were bypassed — the profile is a capability
 * boundary on the credential, not just tool hiding.
 *
 * Base set: the union of the scopes declared by the operations visible in the
 * profile, filtered to the vetted grantable list. Two subtractions keep the
 * credential honest — some READ endpoints require write-capable scopes (e.g.
 * GET /transfers/recipients requires payout:withdraw_funds), and a union
 * alone would hand a read_only credential withdrawal capability:
 *
 *   read_only  drops every write-named scope. The handful of reads gated on
 *              write scopes (transfer recipients, api-key/webhook listings,
 *              swap status) fail with missing_scope — correct for read_only.
 *   standard   drops write-named scopes whose only requiring WRITE
 *              operations are financial/credential (those writes are
 *              admin-only, so standard must not hold their capability).
 *   admin      requests the full union.
 */
export function expandProfileToWhopScopes(
	profile: string,
	operations: ScopedOperation[],
): string[] {
	const writeScopeUsedByNonSensitiveWrite = new Set<string>();
	for (const operation of operations) {
		if (operation.method === "get") continue;
		if (operation.safety.financial || operation.safety.credential) continue;
		for (const scope of operation.scopes) {
			writeScopeUsedByNonSensitiveWrite.add(scope);
		}
	}

	const allowed = (name: string): boolean => {
		if (profile !== "admin" && NON_ADMIN_SCOPE_DENYLIST.has(name)) {
			return false;
		}
		if (isReadNamedScope(name)) return true;
		if (profile === "read_only") return false;
		if (profile === "standard") {
			return writeScopeUsedByNonSensitiveWrite.has(name);
		}
		return true;
	};

	const requested = new Set<string>(IDENTITY_SCOPES);
	for (const operation of operations) {
		if (!operation.profiles.includes(profile)) continue;
		for (const scope of operation.scopes) {
			const name = scope;
			if (GRANTABLE.has(name) && allowed(name)) requested.add(name);
		}
	}
	return [...requested].sort();
}

/**
 * Capabilities that move money, which a Muse credential never holds however
 * the registry classifies the operations that declare them. Some operations
 * that are not marked financial still declare one (POST /payouts/quotes needs
 * payout:withdraw_funds), so the surface filter alone would leak it.
 * payment:manage, payment:dispute and payment:resolution_center are not here:
 * refunds, dispute responses and buyer-complaint actions need them, and Muse
 * reaches writes only through the tools it lists.
 */
const MUSE_DENIED_WHOP_SCOPES = new Set([
	"payment:charge",
	"payment:setup_intent:manage",
	"payout:withdraw_funds",
	"payout:transfer_funds",
	"payout:create_destination",
	"payout:delete_destination",
	"payout:update_destination",
	"payout:account:update",
	"member:payment_methods:manage",
	"member:payment_methods:use",
	"invoice:create",
	"invoice:update",
	"company_token_transaction:create",
	"company:transfer_ownership",
	"company:update_child_fees",
	"crypto_wallet:manage",
	"crypto_wallet:swap",
	"crypto_wallet:trade",
	"airdrop_link:manage",
	"media:generate",
	"domain:manage",
	"partner:handoff",
]);

/**
 * Muse grants hold the scopes of the operations its route serves, minus money
 * capabilities. Listed writes contribute every scope they need; reads,
 * listed or not, only contribute read-named scopes. Some reads declare write
 * scopes as alternatives (API key listings need developer:manage_api_key,
 * some reads accept ai_chat:create), and those must not
 * reach a read-only path.
 */
export function expandMuseToWhopScopes(operations: OperationDef[]): string[] {
	const requested = new Set<string>(IDENTITY_SCOPES);
	for (const operation of operations) {
		if (!operationInSurface(operation, "muse")) continue;
		const listedWrite =
			listedOnSurface(operation) && !operation.annotations.readOnlyHint;
		for (const scope of operation.scopes) {
			if (!GRANTABLE.has(scope) || MUSE_DENIED_WHOP_SCOPES.has(scope)) continue;
			if (listedWrite || isReadNamedScope(scope)) requested.add(scope);
		}
	}
	return [...requested].sort();
}

/**
 * Minimal Whop scopes required by `/gemini/mcp/v1`'s 20 seller tools. Listed
 * explicitly because `GET /stats/time_series/{metric}` accepts several
 * alternative scopes (ads, balances, payouts, child fees) that this route has
 * no use for. Tests verify every listed tool runs on these and every scope is used.
 */
const GEMINI_WHOP_SCOPES = [
	"access_pass:basic:read",
	"access_pass:create",
	"access_pass:update",
	"checkout_configuration:create",
	"company:basic:read",
	"member:basic:read",
	"payment:basic:read",
	"plan:basic:read",
	"plan:create",
	"plan:update",
	"shipment:basic:read",
	"shipment:create",
	"stats:read",
];

export function expandGeminiToWhopScopes(): string[] {
	return [...IDENTITY_SCOPES, ...GEMINI_WHOP_SCOPES].sort();
}

const CHATGPT_DENIED_WHOP_SCOPES = new Set(["member:email:read"]);

// Execute checks each workflow step's scopes in addition to its own.
const CHATGPT_RECOMMENDATION_SCOPES = [
	"automation:manage",
	"automation:write",
	"experiment:manage",
] satisfies (typeof WHOP_SCOPES)[number][];

export function expandChatgptToWhopScopes(
	operations: OperationDef[],
): string[] {
	const scopes = expandProfileToWhopScopes(
		"admin",
		pinnedOperations(operations, CHATGPT_SERVER).filter((operation) =>
			operationInSurface(operation, "chatgpt"),
		),
	);
	return [...new Set([...scopes, ...CHATGPT_RECOMMENDATION_SCOPES])]
		.filter((scope) => !CHATGPT_DENIED_WHOP_SCOPES.has(scope))
		.sort();
}

export { isProfileName, PROFILE_NAMES } from "@whop/mcp-server";
