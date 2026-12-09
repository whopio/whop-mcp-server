import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { OperationDef, SurfaceName } from "@whop/mcp-server";
import {
	expandChatgptToWhopScopes,
	expandGeminiToWhopScopes,
	expandMuseToWhopScopes,
	expandProfileToWhopScopes,
} from "./profile-scopes.ts";
import type { WhopGrantProps } from "./types.ts";

// Where Google's Connected Apps platform sends a user back after sign-in.
const GOOGLE_REDIRECT_HOSTS = new Set([
	"oauth-redirect.googleusercontent.com",
	"oauth-redirect-sandbox.googleusercontent.com",
	"oauth-redirect-test.googleusercontent.com",
]);

function isGoogleRedirect(redirectUri: string): boolean {
	try {
		return GOOGLE_REDIRECT_HOSTS.has(new URL(redirectUri).host);
	} catch {
		return false;
	}
}

export interface HostedRoute {
	readonly path: string;
	readonly surface: SurfaceName;
	/**
	 * Grant profile persisted on OAuth grants for this route. Narrowed routes
	 * mint a route-specific profile whose Whop token holds only that route's
	 * scopes; full/directory routes run on an "admin" grant.
	 */
	readonly grantProfile: string;
	readonly narrowed: boolean;
	readonly expandScopes: (operations: OperationDef[]) => string[];
	readonly matchesFallbackAuthorize?: (authRequest: AuthRequest) => boolean;
	readonly extraGrantProps?: (
		authRequest: AuthRequest,
	) => Partial<WhopGrantProps>;
	readonly serverOptions: {
		readonly feedback: boolean;
		readonly docs: boolean;
		readonly searchAndFetch: boolean;
		readonly promptsAndResources: boolean;
	};
}

const DEFAULT_ROUTE: HostedRoute = {
	path: "/mcp",
	surface: "full",
	grantProfile: "admin",
	narrowed: false,
	expandScopes: (operations) => expandProfileToWhopScopes("admin", operations),
	serverOptions: {
		feedback: true,
		docs: true,
		searchAndFetch: true,
		promptsAndResources: true,
	},
};

export const HOSTED_ROUTES: readonly HostedRoute[] = [
	DEFAULT_ROUTE,
	{
		path: "/claude/mcp",
		surface: "claude_directory",
		grantProfile: "admin",
		narrowed: false,
		expandScopes: (operations) =>
			expandProfileToWhopScopes("admin", operations),
		serverOptions: {
			feedback: true,
			docs: true,
			searchAndFetch: true,
			promptsAndResources: false,
		},
	},
	{
		path: "/chatgpt/mcp",
		surface: "chatgpt",
		grantProfile: "chatgpt",
		narrowed: true,
		expandScopes: expandChatgptToWhopScopes,
		serverOptions: {
			feedback: false,
			docs: true,
			searchAndFetch: true,
			promptsAndResources: false,
		},
	},
	{
		path: "/muse/mcp",
		surface: "muse",
		grantProfile: "muse",
		narrowed: true,
		expandScopes: expandMuseToWhopScopes,
		serverOptions: {
			feedback: false,
			docs: true,
			searchAndFetch: false,
			promptsAndResources: true,
		},
	},
	{
		// Versioned because Google snapshots tool schemas at publish time: a
		// schema change ships as /v2 with a new review.
		path: "/gemini/mcp/v1",
		surface: "gemini",
		grantProfile: "gemini",
		narrowed: true,
		expandScopes: expandGeminiToWhopScopes,
		// Google's Connected Apps sign-in omits RFC 8707 `resource`, so an
		// audience-less request from Google's redirect host still receives the
		// Gemini grant; requests naming another resource (e.g. /mcp) keep it.
		matchesFallbackAuthorize: (authRequest) =>
			[authRequest.resource].flat().every((resource) => !resource) &&
			isGoogleRedirect(authRequest.redirectUri),
		extraGrantProps: (authRequest) =>
			isGoogleRedirect(authRequest.redirectUri)
				? { googleLink: true as const }
				: {},
		serverOptions: {
			feedback: false,
			docs: false,
			searchAndFetch: false,
			promptsAndResources: false,
		},
	},
];

const ROUTE_BY_SURFACE = new Map<SurfaceName, HostedRoute>(
	HOSTED_ROUTES.map((route) => [route.surface, route]),
);

const NARROWED_ROUTE_BY_PROFILE = new Map<string, HostedRoute>(
	HOSTED_ROUTES.filter((route) => route.narrowed).map((route) => [
		route.grantProfile,
		route,
	]),
);

export function routeForSurface(surface: SurfaceName): HostedRoute {
	return ROUTE_BY_SURFACE.get(surface) ?? DEFAULT_ROUTE;
}

export function isNarrowedProfile(profile: string): boolean {
	return NARROWED_ROUTE_BY_PROFILE.has(profile);
}

export function routeForNarrowedProfile(
	profile: string,
): HostedRoute | undefined {
	return NARROWED_ROUTE_BY_PROFILE.get(profile);
}

export function routeForAuthorizeRequest(
	baseUrl: string,
	authRequest: AuthRequest,
): HostedRoute {
	const requested = new Set(
		[authRequest.resource]
			.flat()
			.map((resource) => resource?.replace(/\/+$/, "")),
	);
	for (const route of HOSTED_ROUTES) {
		if (route.narrowed && requested.has(`${baseUrl}${route.path}`)) {
			return route;
		}
	}
	for (const route of HOSTED_ROUTES) {
		if (route.matchesFallbackAuthorize?.(authRequest)) {
			return route;
		}
	}
	return DEFAULT_ROUTE;
}

export function scopesForProfile(
	profile: string,
	operations: OperationDef[],
): string[] {
	return (
		NARROWED_ROUTE_BY_PROFILE.get(profile)?.expandScopes(operations) ??
		expandProfileToWhopScopes(profile, operations)
	);
}
