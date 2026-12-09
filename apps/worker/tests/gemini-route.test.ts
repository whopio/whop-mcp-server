import type {
	AuthRequest,
	TokenExchangeCallbackOptions,
} from "@cloudflare/workers-oauth-provider";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("@cloudflare/workers-oauth-provider", () => ({
	GrantType: {
		AUTHORIZATION_CODE: "authorization_code",
		REFRESH_TOKEN: "refresh_token",
	},
	OAuthError: class OAuthError extends Error {},
}));

const { createMcpApiHandler } = await import("../src/mcp-handler.ts");
const { defaultHandler } = await import("../src/authorize.ts");
const { parseGrantProps } = await import("../src/grant.ts");
const { reconcileGrantOnTokenExchange } =
	await import("../src/token-exchange.ts");
import {
	GEMINI_V1_SERVER,
	operationInSurface,
	pinnedRegistry,
	type SurfaceName,
} from "@whop/mcp-server";
import { openJson, sealJson } from "../src/pending-state.ts";
import {
	expandGeminiToWhopScopes,
	expandProfileToWhopScopes,
} from "../src/profile-scopes.ts";
import { registry } from "../src/registry.ts";
import type { Env, WhopGrantProps } from "../src/types.ts";

const GEMINI_PATH = "/gemini/mcp/v1";
const geminiScopes = expandGeminiToWhopScopes();

const adminGrant: WhopGrantProps = {
	consentVersion: 1,
	whopScope: expandProfileToWhopScopes("admin", registry.operations).join(" "),
	userId: "user_seller",
	userName: "Seller",
	mcpClientName: "Gemini",
	profile: "admin",
	whopAccessToken: "private-access-token",
	whopRefreshToken: "private-refresh-token",
	whopExpiresAt: Date.now() + 3600000,
};
const geminiGrant: WhopGrantProps = {
	...adminGrant,
	profile: "gemini",
	whopScope: geminiScopes.join(" "),
	googleLink: true,
};

const env = {
	MCP_BASE_URL: "https://mcp.whop.test",
	MCP_WHOP_API_ORIGIN: "https://api.whop.test",
	CF_VERSION_METADATA: { id: "test-version" },
} as Env;

function listTools(
	surface: SurfaceName | undefined,
	path: string,
	grant: WhopGrantProps,
): Promise<Response> {
	return createMcpApiHandler(surface).fetch(
		new Request(`https://mcp.whop.test${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
		env,
		{ props: grant } as unknown as ExecutionContext,
	);
}

afterEach(() => vi.unstubAllGlobals());

describe("gemini scopes", () => {
	it("asks only for scopes a listed tool uses and Whop grants", () => {
		const used = new Set(
			pinnedRegistry(registry, GEMINI_V1_SERVER)
				.operations.filter((operation) =>
					operationInSurface(operation, "gemini"),
				)
				.flatMap((operation) => operation.scopes),
		);
		const grantable = new Set(
			expandProfileToWhopScopes("admin", registry.operations),
		);
		for (const scope of geminiScopes) {
			expect(grantable, scope).toContain(scope);
			if (scope !== "openid" && scope !== "profile") {
				expect(used, scope).toContain(scope);
			}
		}
	});
});

describe("gemini route", () => {
	it("serves all 20 frozen seller tools to a Gemini grant and nothing else", async () => {
		const response = await listTools("gemini", GEMINI_PATH, geminiGrant);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			result: { tools: { name: string }[] };
		};
		const names = body.result.tools.map((tool) => tool.name);
		expect(names).toHaveLength(20);
		expect(names).toContain("list_products");
		expect(names).toContain("get_metric_time_series");
		expect(names).toContain("create_shipment");
		expect(names).toContain("create_checkout_configuration");
		for (const name of names) expect(name).toMatch(/^[a-z]+(_[a-z]+)+$/);
		for (const excluded of [
			"connection_status",
			"get_connection_status",
			"search",
			"fetch",
			"search_operations",
			"call_write_operation",
			"docs_search",
			"search_docs",
			"report_feedback",
		]) {
			expect(names).not.toContain(excluded);
		}
	});

	it("rejects non-gemini grants on /gemini/mcp/v1 with its own discovery metadata", async () => {
		for (const profile of ["admin", "chatgpt", "muse"]) {
			const response = await listTools("gemini", GEMINI_PATH, {
				...adminGrant,
				profile,
			});
			expect(response.status, profile).toBe(403);
			expect(response.headers.get("WWW-Authenticate")).toContain(
				`resource_metadata="https://mcp.whop.test/.well-known/oauth-protected-resource${GEMINI_PATH}"`,
			);
		}
	});

	it.each([
		[undefined, "/mcp"],
		["claude_directory", "/claude/mcp"],
		["chatgpt", "/chatgpt/mcp"],
		["muse", "/muse/mcp"],
	] as const)("keeps a Gemini grant off %s (%s)", async (surface, path) => {
		const response = await listTools(surface, path, geminiGrant);
		expect(response.status).toBe(403);
	});

	it("validates googleLink in parseGrantProps", () => {
		expect(parseGrantProps(geminiGrant)).toEqual(geminiGrant);
		expect(parseGrantProps({ ...geminiGrant, googleLink: false })).toBeNull();
		expect(parseGrantProps({ ...geminiGrant, googleLink: "yes" })).toBeNull();
	});
});

describe("gemini sign-in", () => {
	const AUTH_REQUEST: AuthRequest = {
		responseType: "code",
		clientId: "google-client",
		redirectUri: "https://agent.example/callback",
		scope: ["admin"],
		state: "google-state",
		codeChallenge: "challenge",
		codeChallengeMethod: "S256",
	};
	const GOOGLE_REDIRECT = "https://oauth-redirect.googleusercontent.com/r/whop";

	async function authorize(request: Partial<AuthRequest>) {
		let pendingValue = "";
		const response = await defaultHandler.fetch(
			new Request("http://localhost:8788/authorize"),
			{
				MCP_BASE_URL: "http://localhost:8788",
				MCP_WHOP_API_ORIGIN: "https://api.whop.test",
				MCP_STATE_ENCRYPTION_KEY: "test-state-key-16ch",
				MCP_WHOP_OAUTH_CLIENT_SECRET: "apik_test",
				OAUTH_PROVIDER: {
					parseAuthRequest: async () => ({ ...AUTH_REQUEST, ...request }),
					lookupClient: async () => ({ clientId: AUTH_REQUEST.clientId }),
				},
				OAUTH_KV: {
					put: async (_key: string, value: string) => {
						pendingValue = value;
					},
				},
			} as unknown as Env,
		);
		const location = new URL(response.headers.get("Location") ?? "");
		const pending = await openJson<{ profile: string }>(
			"test-state-key-16ch",
			pendingValue,
			location.searchParams.get("state") ?? "",
		);
		return {
			profile: pending?.profile,
			scopes: location.searchParams.get("scope")?.split(" "),
		};
	}

	it.each([
		"http://localhost:8788/gemini/mcp/v1",
		"http://localhost:8788/gemini/mcp/v1/",
	])("narrows a grant requested for %s", async (resource) => {
		const { profile, scopes } = await authorize({ resource });
		expect(profile).toBe("gemini");
		expect(scopes).toEqual(geminiScopes);
	});

	it("narrows an audience-less sign-in from Google's redirect host", async () => {
		const { profile, scopes } = await authorize({
			redirectUri: GOOGLE_REDIRECT,
		});
		expect(profile).toBe("gemini");
		expect(scopes).not.toContain("payout:withdraw_funds");
	});

	it("respects an explicit resource from Google so custom apps on /mcp still work", async () => {
		const { profile } = await authorize({
			redirectUri: GOOGLE_REDIRECT,
			resource: "http://localhost:8788/mcp",
		});
		expect(profile).toBe("admin");
	});

	it("leaves non-Google audience-less requests on a full admin grant", async () => {
		expect((await authorize({})).profile).toBe("admin");
	});
});

describe("Google domain verification", () => {
	const fetchFile = (overrides: Partial<Env>) =>
		defaultHandler.fetch(
			new Request("https://mcp.whop.com/.well-known/google-connected-apps"),
			{ MCP_BASE_URL: "https://mcp.whop.com", ...overrides } as Env,
		);

	it("serves the verification token as JSON with 200", async () => {
		const response = await fetchFile({
			GOOGLE_CONNECTED_APPS_TOKEN: "token_from_console",
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("application/json");
		expect(await response.json()).toEqual({
			verification_tokens: ["token_from_console"],
		});
	});

	it("returns 404 when the token is unset", async () => {
		expect((await fetchFile({})).status).toBe(404);
	});
});

describe("gemini link lifetime and callback marking", () => {
	const dependencies = {
		lookupClient: async () => null,
		now: () => Date.now(),
		refreshWhop: async () => {
			throw new Error("not called");
		},
	};
	const signIn = (grant: WhopGrantProps): TokenExchangeCallbackOptions => ({
		grantType:
			"authorization_code" as TokenExchangeCallbackOptions["grantType"],
		clientId: "google-client",
		userId: grant.userId,
		grantId: "grant_test",
		scope: [grant.profile],
		requestedScope: [grant.profile],
		props: grant,
	});

	it("clears refreshTokenTTL only for a googleLink authorization code exchange", async () => {
		const result = await reconcileGrantOnTokenExchange(
			signIn(geminiGrant),
			dependencies,
		);
		expect(result).toHaveProperty("refreshTokenTTL", undefined);

		for (const other of [
			adminGrant,
			{ ...geminiGrant, googleLink: undefined },
		]) {
			expect(
				await reconcileGrantOnTokenExchange(signIn(other), dependencies),
			).toBeUndefined();
		}
	});

	const MCP_CLIENT = {
		client_id: "agent-client",
		client_name: "Gemini",
		redirect_uri: "https://mcp.whop.test/callback",
	};

	async function completeSignIn(profile: string, redirectUri: string) {
		const completeAuthorization = vi.fn(async () => ({
			redirectTo: `${redirectUri}?code=mcp-code`,
		}));
		const sealed = await sealJson(
			"test-state-key-16ch",
			{
				authRequest: { clientId: "google-client", redirectUri },
				codeVerifier: "code-verifier",
				mcpClient: MCP_CLIENT,
				profile,
				session: "session",
			},
			"state",
		);
		vi.stubGlobal("fetch", async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname === "/oauth/token") {
				return Response.json({
					scope: geminiScopes.join(" "),
					access_token: "access-token",
					mcp_client: MCP_CLIENT,
					refresh_token: "refresh-token",
					expires_in: 3600,
				});
			}
			return Response.json({ sub: "user_seller" });
		});
		await defaultHandler.fetch(
			new Request("http://localhost:8788/callback?state=state&code=code", {
				headers: { Cookie: "mcp_auth_session=session" },
			}),
			{
				MCP_BASE_URL: "http://localhost:8788",
				MCP_WHOP_API_ORIGIN: "https://api.whop.test",
				MCP_STATE_ENCRYPTION_KEY: "test-state-key-16ch",
				MCP_WHOP_OAUTH_CLIENT_SECRET: "apik_test",
				OAUTH_KV: { get: async () => sealed, delete: async () => undefined },
				OAUTH_PROVIDER: { completeAuthorization },
			} as unknown as Env,
		);
		const [call] = completeAuthorization.mock.calls[0] as unknown as [
			{ props: WhopGrantProps },
		];
		return call.props;
	}

	it("marks only Gemini grants whose redirect goes to Google", async () => {
		const marked = await completeSignIn(
			"gemini",
			"https://oauth-redirect.googleusercontent.com/r/whop",
		);
		expect(marked.googleLink).toBe(true);

		for (const [profile, redirectUri] of [
			["gemini", "https://agent.example/callback"],
			["admin", "https://oauth-redirect.googleusercontent.com/r/whop"],
		] as const) {
			const unmarked = await completeSignIn(profile, redirectUri);
			expect(unmarked).not.toHaveProperty("googleLink");
		}
	});
});
