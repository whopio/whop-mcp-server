import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/**
 * Everything the MCP handler needs per grant. Stored end-to-end encrypted by
 * workers-oauth-provider (per-grant key derived from the token), so the Whop
 * tokens are unreadable at rest without a valid MCP token.
 */
export interface WhopGrantProps extends Record<string, unknown> {
	consentVersion: 1;
	whopScope: string;
	userId: string;
	userName: string | null;
	mcpClientName?: string;
	profile: string;
	whopAccessToken: string;
	whopRefreshToken: string;
	whopExpiresAt: number;
	// Set on a Gemini grant whose code went to Google's redirect host so its
	// refresh token outlives the provider's default 30-day TTL (token-exchange.ts).
	googleLink?: true;
}

export interface Env {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthHelpers;
	MCP_BASE_URL: string;
	MCP_WHOP_API_ORIGIN: string;
	MCP_WHOP_OAUTH_CLIENT_SECRET: string;
	MCP_STATE_ENCRYPTION_KEY: string;
	CF_VERSION_METADATA: { id: string };
	// OpenAI's domain verification value for this host. Unset outside Whop's
	// own production deployment.
	OPENAI_APPS_CHALLENGE_TOKEN?: string;
	// Muse's server verification value for this host. Unset outside Whop's
	// own production deployment.
	MUSE_CHALLENGE_TOKEN?: string;
	// Domain verification token from Google's Connected Console. Unset until
	// Whop's app is registered there, and outside production.
	GOOGLE_CONNECTED_APPS_TOKEN?: string;
}
