import type { OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
	DurableObject: class {},
}));

const { default: OAuthProvider, getOAuthApi } =
	await import("@cloudflare/workers-oauth-provider");
const { reconcileGrantOnTokenExchange } =
	await import("../src/token-exchange.ts");
import type { Env, WhopGrantProps } from "../src/types.ts";
import { codeChallengeS256 } from "../src/whop-oidc.ts";

interface StoredKvEntry {
	value: string;
	options?: KVNamespacePutOptions;
}

function memoryKv() {
	const store = new Map<string, StoredKvEntry>();
	const kv = {
		get: async (key: string, opts?: { type?: string }) => {
			const entry = store.get(key);
			if (!entry) return null;
			return opts?.type === "json" ? JSON.parse(entry.value) : entry.value;
		},
		put: async (
			key: string,
			value: string,
			options?: KVNamespacePutOptions,
		) => {
			store.set(key, { value, options });
		},
		delete: async (key: string) => {
			store.delete(key);
		},
		list: async (opts?: { prefix?: string }) => ({
			keys: [...store.keys()]
				.filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
				.map((name) => ({ name })),
			list_complete: true,
			cacheStatus: null,
		}),
	} as unknown as KVNamespace;
	return { kv, store };
}

describe("Google Persistent Linking against real OAuthProvider", () => {
	async function setupProvider(
		refreshWhop: (
			refreshToken: string,
			scope: string,
		) => Promise<{
			scope: string;
			accessToken: string;
			refreshToken: string;
			expiresAt: number;
		}>,
	) {
		const { kv, store } = memoryKv();
		const env = { OAUTH_KV: kv } as Env;
		let nowMs = Date.now();
		const options: OAuthProviderOptions<Env> = {
			apiHandlers: {
				"/gemini/mcp/v1": {
					fetch: async () => new Response("ok"),
				},
			},
			defaultHandler: {
				fetch: async () => new Response("not found", { status: 404 }),
			},
			authorizeEndpoint: "/authorize",
			tokenEndpoint: "/token",
			allowPlainPKCE: false,
			accessTokenTTL: 3600,
			tokenExchangeCallback: (cbOpts) =>
				reconcileGrantOnTokenExchange(cbOpts, {
					lookupClient: (clientId) =>
						getOAuthApi<Env>(options, env).lookupClient(clientId),
					now: () => nowMs,
					refreshWhop,
				}),
		};
		const provider = new OAuthProvider<Env>(options);
		const api = getOAuthApi<Env>(options, env);
		const client = await api.createClient({
			clientName: "Google Gemini",
			redirectUris: ["https://oauth-redirect.googleusercontent.com/r/whop"],
			tokenEndpointAuthMethod: "none",
		});
		return {
			provider,
			api,
			client,
			env,
			store,
			setNow: (ms: number) => {
				nowMs = ms;
			},
		};
	}

	async function issueGrant(
		harness: Awaited<ReturnType<typeof setupProvider>>,
		props: WhopGrantProps,
	) {
		const verifier = "pkce-verifier-value-for-persistent-linking-test";
		const { redirectTo } = await harness.api.completeAuthorization({
			request: {
				responseType: "code",
				clientId: harness.client.clientId,
				redirectUri: "https://oauth-redirect.googleusercontent.com/r/whop",
				scope: ["gemini"],
				state: "state-1",
				codeChallenge: await codeChallengeS256(verifier),
				codeChallengeMethod: "S256",
			},
			userId: props.userId,
			metadata: { profile: props.profile },
			scope: [props.profile],
			props,
		});
		const code = new URL(redirectTo).searchParams.get("code")!;
		const tokenRes = await harness.provider.fetch(
			new Request("https://mcp.whop.test/token", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: harness.client.clientId,
					code,
					redirect_uri: "https://oauth-redirect.googleusercontent.com/r/whop",
					code_verifier: verifier,
				}),
			}),
			harness.env,
			{} as ExecutionContext,
		);
		expect(tokenRes.status).toBe(200);
		return (await tokenRes.json()) as {
			access_token: string;
			refresh_token: string;
		};
	}

	const baseProps: WhopGrantProps = {
		consentVersion: 1,
		whopScope: "openid profile company:basic:read",
		userId: "user_seller",
		userName: "Seller",
		mcpClientName: "Google Gemini",
		profile: "gemini",
		whopAccessToken: "whop-at-0",
		whopRefreshToken: "whop-rt-0",
		whopExpiresAt: Date.now() + 3600_000,
	};

	it("stores googleLink grants with no expiry and keeps non-Google grants on the 30-day TTL", async () => {
		const refreshWhop = vi.fn();
		const google = await setupProvider(refreshWhop);
		await issueGrant(google, { ...baseProps, googleLink: true });
		const [googleGrantEntry] = [...google.store.entries()].filter(([k]) =>
			k.startsWith("grant:"),
		);
		const googleGrant = JSON.parse(googleGrantEntry[1].value) as {
			expiresAt?: number;
		};
		expect(googleGrant.expiresAt).toBeUndefined();
		expect(googleGrantEntry[1].options?.expiration).toBeUndefined();
		expect(googleGrantEntry[1].options?.expirationTtl).toBeUndefined();

		const other = await setupProvider(refreshWhop);
		await issueGrant(other, baseProps);
		const [otherGrantEntry] = [...other.store.entries()].filter(([k]) =>
			k.startsWith("grant:"),
		);
		const otherGrant = JSON.parse(otherGrantEntry[1].value) as {
			expiresAt?: number;
		};
		expect(otherGrant.expiresAt).toBeTypeOf("number");
		expect(otherGrantEntry[1].options?.expiration).toBeTypeOf("number");
	});

	it("continues refreshing when Google replays the original refresh token across multiple rotations", async () => {
		let rotation = 0;
		const refreshWhop = vi.fn(async (_rt: string, scope: string) => {
			rotation += 1;
			return {
				scope,
				accessToken: `whop-at-${rotation}`,
				refreshToken: `whop-rt-${rotation}`,
				expiresAt: Date.now() + 7200_000,
			};
		});
		const harness = await setupProvider(refreshWhop);
		const initial = await issueGrant(harness, {
			...baseProps,
			whopExpiresAt: Date.now() + 60_000,
			googleLink: true,
		});
		const originalRefreshToken = initial.refresh_token;

		for (let round = 1; round <= 3; round += 1) {
			if (round === 2) {
				// Force an upstream Whop token refresh so grantProps re-encrypts.
				harness.setNow(Date.now() + 60_000);
			}
			const res = await harness.provider.fetch(
				new Request("https://mcp.whop.test/token", {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "refresh_token",
						client_id: harness.client.clientId,
						refresh_token: originalRefreshToken,
					}),
				}),
				harness.env,
				{} as ExecutionContext,
			);
			expect(res.status, `refresh round ${round}`).toBe(200);
			const body = (await res.json()) as {
				access_token: string;
				refresh_token: string;
			};
			expect(body.access_token).toBeTruthy();
			expect(body.refresh_token).not.toBe(originalRefreshToken);
		}
		expect(refreshWhop).toHaveBeenCalledTimes(1);
		expect(refreshWhop).toHaveBeenCalledWith(
			"whop-rt-0",
			"openid profile company:basic:read",
		);
	});
});
