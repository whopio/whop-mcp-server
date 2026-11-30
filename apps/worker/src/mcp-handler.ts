import type { SurfaceName } from "@whop/mcp-server";
import { createStreamableHttpHandler } from "@whop/mcp-server/streamable-http";
import {
	attributionHeaders,
	credentialAdapterFromProps,
	EXPIRY_SLACK_MS,
	parseGrantProps,
	principalFromProps,
	readPluginSource,
	StructuredLogAuditSink,
	unauthorized,
	wrongRoute,
} from "./grant.ts";
import { registry } from "./registry.ts";
import { isNarrowedProfile, routeForSurface } from "./routes.ts";
import type { Env } from "./types.ts";

/**
 * The authenticated MCP handler for one route. workers-oauth-provider has
 * already validated the MCP access token and decrypted the grant props by the
 * time this runs; the props carry the server-side Whop credential, which is
 * never exposed to the client or the model.
 *
 * `surface` is fixed per route, so what a connection can reach depends only
 * on the URL it was configured with — never on a header the client sends.
 */
export function createMcpApiHandler(surface: SurfaceName = "full") {
	const route = routeForSurface(surface);
	return {
		async fetch(
			request: Request,
			env: Env,
			ctx: ExecutionContext,
		): Promise<Response> {
			const pathname = new URL(request.url).pathname;
			// A client that signs in again follows this header to the resource it
			// requests. The root document would get it a full-scope grant, which
			// narrowed routes reject.
			const metadataPath = route.narrowed ? pathname : "";
			const props = parseGrantProps(ctx.props);
			if (!props) {
				return unauthorized(
					env,
					"Grant is missing its Whop credential.",
					metadataPath,
				);
			}
			// A token with no audience passes the provider's route check, so enforce
			// profile isolation in both directions: narrowed routes require their
			// own profile, and non-narrowed routes reject any narrowed profile.
			const wrongProfile = route.narrowed
				? props.profile !== route.grantProfile
				: isNarrowedProfile(props.profile);
			if (wrongProfile) {
				return wrongRoute(env, pathname);
			}
			// The MCP access token TTL matches Whop's, so an expired Whop token
			// means this MCP token is at end of life too: 401 here drives the
			// client through /token refresh, where the Whop token is rotated.
			if (props.whopExpiresAt <= Date.now() + EXPIRY_SLACK_MS) {
				return unauthorized(
					env,
					"The connection's credential expired. Refresh the access token.",
					metadataPath,
				);
			}

			const handler = createStreamableHttpHandler({
				registry,
				auditSink: new StructuredLogAuditSink(),
				baseUrl: `${env.MCP_WHOP_API_ORIGIN}/api/v1`,
				requireHttps: env.MCP_BASE_URL.startsWith("https://"),
				surface,
				toolListing: "compact",
				...route.serverOptions,
				authenticator: {
					async authenticate() {
						const pluginSource = readPluginSource(request);
						return {
							principal: principalFromProps(props),
							clientName: props.mcpClientName,
							credentialAdapter: credentialAdapterFromProps(props),
							pluginSource,
							extraHeaders: attributionHeaders(env, props, pluginSource),
						};
					},
				},
			});
			return handler(request);
		},
	};
}
