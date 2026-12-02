const SERVER_CARD_PATH = "/.well-known/mcp/server-card.json";

export function serverCardResponse(
	pathname: string,
	mcpBaseUrl: string,
): Response | undefined {
	if (pathname !== SERVER_CARD_PATH) return undefined;
	return Response.json(
		{
			name: "com.whop/mcp",
			title: "Whop",
			description:
				"Run a Whop business from an AI agent: products, payments, members, courses and analytics. Public Whop-wide market data, such as which industries and niches make the most money (the reports behind whop.com/trends), needs no account.",
			websiteUrl: "https://whop.com",
			documentationUrl: "https://docs.whop.com/developer/guides/ai_and_mcp",
			remotes: [{ type: "streamable-http", url: `${mcpBaseUrl}/mcp` }],
			authentication: {
				required: true,
				schemes: ["oauth2"],
				resourceMetadata: `${mcpBaseUrl}/.well-known/oauth-protected-resource`,
			},
			publicData: [
				{
					tool: "get_platform_trends_report",
					description:
						"Industries, niches and product categories ranked by revenue and growth across all of Whop. Also served without authentication over REST at https://api.whop.com/api/v1/stats/reports/platform_trends.",
				},
			],
		},
		{ headers: { "Cache-Control": "public, max-age=3600" } },
	);
}
