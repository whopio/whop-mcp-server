import {
	GrantType,
	OAuthError,
	type TokenExchangeCallbackOptions,
	type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import { normalizeMcpClientName, parseGrantProps } from "./grant.ts";
import type { WhopGrantProps } from "./types.ts";
import { WhopOidcError, type WhopTokens } from "./whop-oidc.ts";

const REFRESH_AHEAD_MS = 15 * 60 * 1000;

interface TokenExchangeDependencies {
	lookupClient(clientId: string): Promise<{ clientName?: string } | null>;
	now(): number;
	refreshWhop(refreshToken: string, scope: string): Promise<WhopTokens>;
}

export async function reconcileGrantOnTokenExchange(
	options: TokenExchangeCallbackOptions,
	dependencies: TokenExchangeDependencies,
): Promise<TokenExchangeCallbackResult | undefined> {
	const props = parseGrantProps(options.props);
	if (!props) {
		throw new OAuthError("invalid_grant", {
			description: "Reconnect to approve this MCP client.",
		});
	}
	if (
		options.grantType === GrantType.AUTHORIZATION_CODE &&
		props.googleLink === true
	) {
		// Google Persistent Linking expects links not to expire after 30 days.
		// workers-oauth-provider 0.8.2 checks `"refreshTokenTTL" in result` and
		// omits KV expiration when explicitly `undefined`; omitting the key keeps
		// the default 30-day TTL. An idle link still expires with Whop's token.
		return { refreshTokenTTL: undefined };
	}
	if (options.grantType !== GrantType.REFRESH_TOKEN) return undefined;
	if (props.whopExpiresAt > dependencies.now() + REFRESH_AHEAD_MS) {
		return undefined;
	}

	let mcpClientName = normalizeMcpClientName(props.mcpClientName);
	if (!mcpClientName) {
		try {
			const client = await dependencies.lookupClient(options.clientId);
			mcpClientName = normalizeMcpClientName(client?.clientName);
		} catch (error) {
			console.warn(
				JSON.stringify({
					type: "mcp_oauth_error",
					event: "client_name_backfill_failed",
					grantId: options.grantId,
					error: error instanceof Error ? error.name : "unknown",
				}),
			);
		}
	}

	let tokens: WhopTokens;
	try {
		tokens = await dependencies.refreshWhop(
			props.whopRefreshToken,
			props.whopScope,
		);
	} catch (error) {
		if (error instanceof WhopOidcError && error.status === 401) {
			console.log(
				JSON.stringify({
					type: "mcp_oauth_error",
					event: "upstream_refresh_terminal",
					grantId: options.grantId,
				}),
			);
			throw new OAuthError("invalid_grant", {
				description:
					"The connection's Whop credential is no longer valid. Reconnect to re-authorize.",
			});
		}
		throw error;
	}

	const newProps: WhopGrantProps = {
		...props,
		whopAccessToken: tokens.accessToken,
		whopRefreshToken: tokens.refreshToken,
		whopExpiresAt: tokens.expiresAt,
	};
	if (mcpClientName) {
		newProps.mcpClientName = mcpClientName;
	} else {
		delete newProps.mcpClientName;
	}

	if (mcpClientName && !normalizeMcpClientName(props.mcpClientName)) {
		console.log(
			JSON.stringify({
				type: "mcp_oauth_grant",
				event: "client_name_backfilled",
				grantId: options.grantId,
			}),
		);
	}

	return { newProps };
}
