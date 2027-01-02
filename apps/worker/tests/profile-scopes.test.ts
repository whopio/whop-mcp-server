import { CHATGPT_TOOLS } from "@whop/mcp-server";
import { describe, expect, it } from "vitest";
import {
	expandChatgptToWhopScopes,
	expandMuseToWhopScopes,
	expandProfileToWhopScopes,
	isProfileName,
	PROFILE_NAMES,
	WHOP_SCOPES,
} from "../src/profile-scopes.ts";
import { registry } from "../src/registry.ts";

const operations = registry.operations;

// The CLI's list exists only in the monorepo; the public mirror has no copy to
// compare against. Importing it at run time keeps type checking from resolving
// it there.
const CLI_SCOPES_MODULE = "../../../../packages/cli/src/auth/scopes.ts";

describe("muse scopes", () => {
	it("holds the scopes its listed tools need, refunds included, but no transfers, payouts or charges", () => {
		const scopes = expandMuseToWhopScopes(operations);
		expect(scopes).toContain("payment:basic:read");
		expect(scopes).toContain("payment:dispute:read");
		expect(scopes).toContain("payment:resolution_center_case:read");
		expect(scopes).toContain("courses:update");
		expect(scopes).toContain("company:update");
		expect(scopes).toContain("checkout_configuration:create");
		expect(scopes).toContain("support_chat:create");
		expect(scopes).toContain("payment:manage");
		expect(scopes).toContain("payment:dispute");
		expect(scopes).toContain("payment:resolution_center");
		for (const excluded of [
			"payment:charge",
			"payout:withdraw_funds",
			"payout:update_destination",
			"payout:transfer_funds",
			"crypto_wallet:swap",
			"invoice:create",
			"media:generate",
			"ai_chat:create",
		]) {
			expect(scopes).not.toContain(excluded);
		}
	});
});

describe("chatgpt scopes", () => {
	it("requests only scopes that operations in chatgpt-tools.json declare, and none of these money-moving ones", () => {
		const scopes = expandChatgptToWhopScopes(operations);
		const declared = new Set(
			operations
				.filter((op) =>
					Object.hasOwn(CHATGPT_TOOLS, `${op.method.toUpperCase()} ${op.path}`),
				)
				.flatMap((op) => op.scopes),
		);
		expect(scopes.length).toBeGreaterThan(2);
		expect(
			scopes.filter(
				(scope) =>
					!declared.has(scope) && !["openid", "profile"].includes(scope),
			),
		).toEqual([]);
		for (const excluded of [
			"payment:charge",
			"invoice:create",
			"payout:withdraw_funds",
			"payout:transfer_funds",
			"developer:manage_api_key",
		]) {
			expect(scopes).not.toContain(excluded);
		}
	});

	it("never requests buyer emails, even though exports declare member:email:read", () => {
		const declaresEmail = operations.some(
			(op) =>
				Object.hasOwn(CHATGPT_TOOLS, `${op.method.toUpperCase()} ${op.path}`) &&
				op.scopes.includes("member:email:read"),
		);
		expect(declaresEmail).toBe(true);
		expect(expandChatgptToWhopScopes(operations)).not.toContain(
			"member:email:read",
		);
	});
});

describe("profile scopes", () => {
	it("bounds each profile to the scopes its visible operations declare", () => {
		const readOnly = expandProfileToWhopScopes("read_only", operations);
		expect(readOnly).toContain("openid");
		expect(readOnly).toContain("payment:basic:read");
		expect(readOnly).not.toContain("payment:charge");
		expect(readOnly).not.toContain("payment:manage");
		expect(readOnly).not.toContain("payout:withdraw_funds");

		const standard = expandProfileToWhopScopes("standard", operations);
		expect(standard).toContain("chat:message:create");
		expect(standard).not.toContain("payment:charge");
		expect(standard).not.toContain("payout:withdraw_funds");

		const admin = expandProfileToWhopScopes("admin", operations);
		expect(admin).toContain("payment:charge");
		expect(admin).toContain("payout:withdraw_funds");
	});

	it("grants the scopes partner tools need, keeping handoffs and money-moving ones on admin", () => {
		const readOnly = expandProfileToWhopScopes("read_only", operations);
		expect(readOnly).toContain("partner:referral_request:read");
		expect(readOnly).not.toContain("partner:referral_request:create");
		expect(readOnly).not.toContain("partner:fees:update");

		const standard = expandProfileToWhopScopes("standard", operations);
		expect(standard).toContain("partner:referral_request:create");
		expect(standard).toContain("partner:referral_request:cancel");
		expect(standard).toContain("partner:referral_request:decline");
		expect(standard).not.toContain("partner:referral_request:accept");
		expect(standard).toContain("partner:fees:update");
		expect(standard).not.toContain("partner:handoff");

		const admin = expandProfileToWhopScopes("admin", operations);
		expect(admin).toContain("partner:referral_request:accept");
		expect(admin).toContain("partner:fees:update");
		expect(admin).toContain("partner:handoff");
	});

	it("requests the spec's scope names verbatim when grantable", () => {
		const scopes = expandProfileToWhopScopes("standard", [
			{
				profiles: ["standard"],
				scopes: ["access_pass:create"],
				method: "post",
				safety: { financial: false, credential: false },
			},
		]);
		expect(scopes).toContain("access_pass:create");
	});

	it("drops permissions with no grantable OAuth scope", () => {
		const scopes = expandProfileToWhopScopes("admin", [
			{
				profiles: ["admin"],
				scopes: ["some_future:permission"],
				method: "post",
				safety: { financial: false, credential: false },
			},
		]);
		expect(scopes).not.toContain("some_future:permission");
	});

	it("keeps domain management, which buys domains, on admin credentials only", () => {
		const domainOperations = [
			{
				profiles: ["read_only", "standard", "admin"],
				scopes: ["domain:read"],
				method: "get",
				safety: { financial: false, credential: false },
			},
			{
				profiles: ["standard", "admin"],
				scopes: ["domain:manage"],
				method: "delete",
				safety: { financial: false, credential: false },
			},
		];
		expect(expandProfileToWhopScopes("read_only", domainOperations)).toContain(
			"domain:read",
		);
		expect(
			expandProfileToWhopScopes("standard", domainOperations),
		).not.toContain("domain:manage");
		expect(expandProfileToWhopScopes("admin", domainOperations)).toContain(
			"domain:manage",
		);
	});

	it("treats CLI OAuth scopes as grantable", () => {
		const scopes = expandProfileToWhopScopes("admin", [
			{
				profiles: ["admin"],
				scopes: [
					"experiment:read",
					"experiment:manage",
					"bounty:update",
					"bounty:submission:create",
					"bounty:submission:delete",
					"user:notifications:read",
					"user:notifications:update",
					"payment:resolution_center_case:manage",
					"crypto_wallet:swap",
				],
				method: "post",
				safety: { financial: false, credential: false },
			},
		]);
		expect(scopes).toContain("experiment:read");
		expect(scopes).toContain("experiment:manage");
		expect(scopes).toContain("bounty:update");
		expect(scopes).toContain("bounty:submission:create");
		expect(scopes).toContain("user:notifications:read");
		expect(scopes).toContain("payment:resolution_center_case:manage");
		expect(scopes).toContain("crypto_wallet:swap");
	});

	it("matches the CLI's OAuth scope list, so a scope added there is grantable here", async (context) => {
		const url = new URL(
			CLI_SCOPES_MODULE,
			(import.meta as ImportMeta & { url: string }).url,
		);
		const cli = (await import(/* @vite-ignore */ url.href).catch(
			() => undefined,
		)) as { WHOP_SCOPES: readonly string[] } | undefined;
		if (!cli) context.skip();
		expect(cli?.WHOP_SCOPES.length).toBeGreaterThan(0);
		expect([...WHOP_SCOPES].sort()).toEqual(
			[...(cli?.WHOP_SCOPES ?? [])].sort(),
		);
	});

	it("requests a scope for every listed operation, except these the OAuth server cannot grant", () => {
		// Not user-grantable in the backend scope registry (user: false or
		// first-party only), so requesting them fails the whole login. Their
		// operations stay hidden; keep search text from advertising them.
		const NOT_USER_GRANTABLE = new Set([
			"developer:manage_webhook",
			"user:webhook:create",
			"developer:manage_api_key",
			"developer:manage_oidc_trust",
			"company:delete_child",
			"company:suspend_child",
			"company:update_child_fees",
			"developer:app_installation:update",
			"authorized_user:create",
			"authorized_user:delete",
			// TODO: request the scopes below once the backend that declares them is live; before that they fail the whole login.
			"member:reports_to:update",
			"member:role:update",
			"member:payout_share:update",
			"member:team_name:update",
			"authorized_role:manage",
			"partner:email:read",
			"partner:commission_advance:update",
			"partner:commission_advance:accept",
			"partner:business:delete",
			"referral:basic:read",
			"membership:create",
			"crypto_wallet:manage",
			"crypto_wallet:trade",
		]);
		const grantable = new Set<string>(WHOP_SCOPES);
		const missing = new Set<string>();
		for (const operation of operations) {
			const reachable = operation.scopeAlternatives.some((alternative) =>
				alternative.every((scope) => grantable.has(scope)),
			);
			if (reachable) continue;
			for (const scope of operation.scopes) {
				if (!grantable.has(scope) && !NOT_USER_GRANTABLE.has(scope)) {
					missing.add(scope);
				}
			}
		}
		expect([...missing]).toEqual([]);
	});

	it("gives admin the ad pixel, email and automation scopes and keeps the manage/send ones off other profiles", () => {
		const admin = expandProfileToWhopScopes("admin", operations);
		for (const scope of [
			"ad_pixel:manage",
			"email:read",
			"email:manage",
			"email:send",
			"automation:read",
			"automation:write",
			"automation:manage",
		]) {
			expect(admin).toContain(scope);
		}
		for (const profile of ["read_only", "standard"]) {
			const scopes = expandProfileToWhopScopes(profile, operations);
			for (const denied of [
				"ad_pixel:manage",
				"email:manage",
				"email:send",
				"automation:manage",
			]) {
				expect(scopes, `${profile} must not hold ${denied}`).not.toContain(
					denied,
				);
			}
		}
		expect(expandProfileToWhopScopes("read_only", operations)).toContain(
			"email:read",
		);
	});

	it("never hands a non-admin credential a financial-action scope", () => {
		for (const profile of ["read_only", "standard"]) {
			const scopes = expandProfileToWhopScopes(profile, operations);
			for (const denied of [
				"payment:charge",
				"payment:manage",
				"payout:withdraw_funds",
				"payout:transfer_funds",
				"payout:create_destination",
				"crypto_wallet:swap",
				"developer:manage_api_key",
			]) {
				expect(scopes, `${profile} must not hold ${denied}`).not.toContain(
					denied,
				);
			}
		}
	});

	it("keeps ordinary write scopes in standard", () => {
		const standard = expandProfileToWhopScopes("standard", operations);
		expect(standard).toContain("access_pass:create");
		expect(standard).toContain("plan:create");
	});

	it("recognizes exactly the three profiles", () => {
		for (const profile of PROFILE_NAMES) {
			expect(isProfileName(profile)).toBe(true);
		}
		expect(isProfileName("full_admin")).toBe(false);
		expect(isProfileName("")).toBe(false);
	});

	it("always includes the scope backing accounts_list (agents resolve business names with it)", () => {
		const accountsList = operations.find(
			(op) => op.toolName === "accounts_list",
		);
		expect(accountsList).toBeDefined();
		for (const profile of PROFILE_NAMES) {
			const scopes = expandProfileToWhopScopes(profile, operations);
			for (const scope of accountsList!.scopes) {
				expect(scopes, `${profile} must carry ${scope}`).toContain(scope);
			}
		}
	});
});
