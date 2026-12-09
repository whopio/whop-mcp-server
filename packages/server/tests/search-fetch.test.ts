import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createWhopMcpServer } from "../src/runtime/server.ts";
import { InMemoryAuditSink } from "../src/safety/audit.ts";
import {
	buildRealRegistry,
	fakeFetch,
	principalFixture,
	staticCredential,
} from "./helpers.ts";

const registry = buildRealRegistry();

async function connect(
	options: { fetch?: typeof fetch; auditSink?: InMemoryAuditSink } = {},
) {
	const { server } = createWhopMcpServer({
		registry,
		credentialAdapter: staticCredential(),
		principal: principalFixture(),
		fetch: options.fetch ?? fakeFetch().fetch,
		baseUrl: "https://api.whop.test/api/v1",
		searchAndFetch: true,
		auditSink: options.auditSink,
	});
	const client = new Client({ name: "test-client", version: "1.0.0" });
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	return client;
}

function parseResult(result: unknown): Record<string, unknown> {
	const content = (result as { content: { type: string; text: string }[] })
		.content;
	return JSON.parse(content[0].text);
}

describe("search and fetch tools", () => {
	it("lists search and fetch when enabled, and omits them by default", async () => {
		const withSearchAndFetch = await connect();
		const listedTools = (await withSearchAndFetch.listTools()).tools;
		const tools = listedTools.map((tool) => tool.name);
		expect(tools).toContain("search");
		expect(tools).toContain("fetch");
		for (const name of ["search", "fetch"]) {
			const schema = listedTools.find(
				(tool) => tool.name === name,
			)?.inputSchema;
			expect(schema?.properties).not.toHaveProperty("intent");
			expect(schema?.properties).not.toHaveProperty("intent_id");
		}

		const { server } = createWhopMcpServer({
			registry,
			credentialAdapter: staticCredential(),
			principal: principalFixture(),
			fetch: fakeFetch().fetch,
		});
		const client = new Client({ name: "t", version: "1.0.0" });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(st), client.connect(ct)]);
		const defaults = (await client.listTools()).tools.map((t) => t.name);
		expect(defaults).not.toContain("search");
		expect(defaults).not.toContain("fetch");
	});

	it("searches list endpoints and filters by keyword", async () => {
		const { fetch } = fakeFetch((request) => ({
			body: {
				data: request.url.includes("/products")
					? [
							{ id: "prod_alpha1", title: "Alpha Course" },
							{ id: "prod_beta22", title: "Beta Club" },
						]
					: [],
			},
		}));
		const client = await connect({ fetch });
		const result = parseResult(
			await client.callTool({ name: "search", arguments: { query: "alpha" } }),
		);
		const results = result.results as { id: string; title: string }[];
		expect(results.some((r) => r.id === "prod_alpha1")).toBe(true);
		expect(results.some((r) => r.id === "prod_beta22")).toBe(false);
	});

	it("fetches one record by prefixed id and rejects unknown prefixes", async () => {
		const { fetch, requests } = fakeFetch(() => ({
			body: { id: "plan_x1", price: 500 },
		}));
		const client = await connect({ fetch });
		const fetched = parseResult(
			await client.callTool({ name: "fetch", arguments: { id: "plan_x1" } }),
		);
		expect(fetched.id).toBe("plan_x1");
		expect(String(fetched.text)).toContain("500");
		expect(requests[0].url).toContain("/variants/plan_x1");

		const bad = await client.callTool({
			name: "fetch",
			arguments: { id: "zz_nope" },
		});
		expect(bad.isError).toBe(true);
	});

	it("fetches dispute ids (dspt_ prefix)", async () => {
		const { fetch, requests } = fakeFetch(() => ({
			body: { id: "dspt_x1", status: "needs_response" },
		}));
		const client = await connect({ fetch });
		const fetched = parseResult(
			await client.callTool({
				name: "fetch",
				arguments: { id: "dspt_x1" },
			}),
		);
		expect(fetched.id).toBe("dspt_x1");
		expect(String(fetched.text)).toContain("needs_response");
		expect(requests[0].url).toContain("/disputes/dspt_x1");
	});

	it("fetches member ids returned by search (mber_ prefix)", async () => {
		const { fetch, requests } = fakeFetch(() => ({
			body: { id: "mber_x1", name: "Sam" },
		}));
		const client = await connect({ fetch });
		const fetched = parseResult(
			await client.callTool({ name: "fetch", arguments: { id: "mber_x1" } }),
		);
		expect(fetched.id).toBe("mber_x1");
		expect(requests[0].url).toContain("/members/mber_x1");
	});

	it.each([
		["prod_x1", "/products/prod_x1"],
		["pass_x1", "/products/pass_x1"],
		["plan_x1", "/variants/plan_x1"],
		["pay_x1", "/payments/pay_x1"],
		["mem_x1", "/memberships/mem_x1"],
		["mber_x1", "/members/mber_x1"],
		["user_x1", "/users/user_x1"],
		["dspt_x1", "/disputes/dspt_x1"],
		["rf_x1", "/refunds/rf_x1"],
		["wdrl_x1", "/payouts/wdrl_x1"],
	])("fetches %s from %s", async (id, path) => {
		const { fetch, requests } = fakeFetch(() => ({ body: { id } }));
		const client = await connect({ fetch });
		const result = await client.callTool({ name: "fetch", arguments: { id } });
		expect(result.isError).toBeFalsy();
		expect(new URL(requests[0].url).pathname).toBe(`/api/v1${path}`);
	});

	it("records each fetch in the audit log", async () => {
		const auditSink = new InMemoryAuditSink();
		const { fetch } = fakeFetch(() => ({ body: { id: "dspt_x1" } }));
		const client = await connect({ fetch, auditSink });
		await client.callTool({ name: "fetch", arguments: { id: "dspt_x1" } });
		expect(auditSink.events).toMatchObject([
			{ toolName: "disputes_get", outcome: "executed", via: "fetch" },
		]);
		expect(auditSink.events[0]).not.toHaveProperty("calledAs");
	});
});
