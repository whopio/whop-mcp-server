import type { JsonSchema, OperationDef } from "../registry/types.ts";
import type { PrincipalContext } from "../policy/types.ts";
import type { BuiltinTool, ToolDefinition } from "./builtin-tool.ts";
import { idPrefix } from "../registry/ids.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { recordParam, WhopMcpError } from "./errors.ts";
import type { OperationExecutor } from "./operation-tools.ts";

/**
 * The `search` and `fetch` tools: a keyword search across a business's primary
 * resources, and one record by id. ChatGPT outside developer mode (and in deep
 * research) calls only these two, and other clients follow the same
 * convention, so routes turn them on with the `searchAndFetch` option. Both
 * are read-only and reach the API through the dispatcher like every other
 * tool.
 */

const SEARCH_SOURCES = [
	{
		toolName: "products_list",
		type: "product",
		titleFields: ["title", "name"],
	},
	{
		toolName: "variants_list",
		type: "variant",
		titleFields: ["title", "internal_notes"],
	},
	{ toolName: "payments_list", type: "payment", titleFields: ["id", "status"] },
	{
		toolName: "members_list",
		type: "member",
		titleFields: ["name", "username", "email"],
	},
] as const;

// Without a business, the API lists products and payments but not variants
// or members.
const SEARCH_TOOLS_WITHOUT_ACCOUNT = new Set([
	"products_list",
	"payments_list",
]);

// Legacy product ids: the API takes pass_ as well as prod_
// (AccessPass::TAG_PREFIXES), but the spec names only prod_.
const PREFIX_ALIASES: Readonly<Record<string, string>> = { pass: "prod" };

const QUERY_INPUT: JsonSchema = {
	type: "string",
	description: "Keywords to match.",
};

const SEARCH_TOOL: ToolDefinition = {
	name: "search",
	description:
		"Search a business's products, variants, payments, and members by keyword. Returns result IDs for use with fetch.",
	inputSchema: {
		type: "object",
		properties: {
			query: QUERY_INPUT,
			account_id: {
				type: "string",
				description:
					"Business to search (biz_). Without it, only marketplace products and your payments are searched.",
			},
		},
		required: ["query"],
		additionalProperties: false,
	},
	annotations: { title: "Search", readOnlyHint: true },
};

const SEARCH_TOOL_WITHOUT_ACCOUNT: ToolDefinition = {
	...SEARCH_TOOL,
	inputSchema: {
		...SEARCH_TOOL.inputSchema,
		properties: { query: QUERY_INPUT },
	},
};

const FETCH_TOOL: ToolDefinition = {
	name: "fetch",
	description:
		"Fetch the full record for one Whop resource ID, such as one returned by search (e.g. prod_…, plan_…, pay_…, mem_…, dspt_…).",
	inputSchema: {
		type: "object",
		properties: {
			id: { type: "string", description: "The resource ID to fetch." },
		},
		required: ["id"],
		additionalProperties: false,
	},
	annotations: { title: "Fetch", readOnlyHint: true },
};

interface SearchResult {
	id: string;
	title: string;
	url: string;
}

function findOperation(
	operations: OperationDef[],
	toolName: string,
): OperationDef | undefined {
	return operations.find((op) => op.toolName === toolName);
}

function rowsOf(body: unknown): Record<string, unknown>[] {
	if (body === null || typeof body !== "object") return [];
	const data = (body as { data?: unknown }).data;
	if (!Array.isArray(data)) return [];
	return data.filter(
		(row): row is Record<string, unknown> =>
			row !== null && typeof row === "object",
	);
}

function rowTitle(
	row: Record<string, unknown>,
	titleFields: readonly string[],
): string {
	for (const field of titleFields) {
		const value = row[field];
		if (typeof value === "string" && value) return value;
	}
	return String(row.id ?? "");
}

async function runSearch(
	query: string,
	accountId: string | null,
	visibleOps: OperationDef[],
	dispatcher: Dispatcher,
	principal: PrincipalContext,
): Promise<{ results: SearchResult[] }> {
	const needle = query.trim().toLowerCase();
	const pool = accountId
		? SEARCH_SOURCES
		: SEARCH_SOURCES.filter((source) =>
				SEARCH_TOOLS_WITHOUT_ACCOUNT.has(source.toolName),
			);
	const sources = pool
		.map((source) => ({
			source,
			operation: findOperation(visibleOps, source.toolName),
		}))
		.filter(
			(
				entry,
			): entry is {
				source: (typeof SEARCH_SOURCES)[number];
				operation: OperationDef;
			} => entry.operation !== undefined,
		);

	const settled = await Promise.allSettled(
		sources.map(({ operation }) =>
			dispatcher.dispatch(
				operation,
				accountId && operation.accountParam
					? { [operation.accountParam]: accountId }
					: {},
				principal,
			),
		),
	);

	const results: SearchResult[] = [];
	settled.forEach((outcome, index) => {
		if (outcome.status !== "fulfilled") return;
		const { source } = sources[index];
		for (const row of rowsOf(outcome.value.body)) {
			const id = typeof row.id === "string" ? row.id : null;
			if (!id) continue;
			const title = rowTitle(row, source.titleFields);
			const haystack = `${id} ${title}`.toLowerCase();
			if (needle && !haystack.includes(needle)) continue;
			results.push({
				id,
				title: `${title} (${source.type})`,
				url: `https://whop.com/dashboard`,
			});
		}
	});
	return { results: results.slice(0, 50) };
}

function fetchOperation(
	id: string,
	visibleOps: OperationDef[],
	idGets: Readonly<Record<string, string>>,
): OperationDef | undefined {
	const prefix = idPrefix(id);
	if (!prefix) return undefined;
	const key = Object.hasOwn(PREFIX_ALIASES, prefix)
		? PREFIX_ALIASES[prefix]
		: prefix;
	if (!Object.hasOwn(idGets, key)) return undefined;
	return findOperation(visibleOps, idGets[key]);
}

/** How a route lists search or fetch in place of the defaults. */
export type SearchFetchToolCopy = Pick<
	ToolDefinition,
	"name" | "description" | "annotations"
>;

export interface SearchToolOptions {
	/** Whether the tool takes an account_id to search inside one business. */
	takesAccount?: boolean;
	copy?: SearchFetchToolCopy;
}

export function searchTool(
	visibleOps: OperationDef[],
	dispatcher: Dispatcher,
	principal: PrincipalContext,
	{ takesAccount = true, copy }: SearchToolOptions = {},
): BuiltinTool {
	return {
		definition: {
			...(takesAccount ? SEARCH_TOOL : SEARCH_TOOL_WITHOUT_ACCOUNT),
			...copy,
		},
		call: async (args) => {
			const query = typeof args.query === "string" ? args.query : "";
			const accountId =
				takesAccount && typeof args.account_id === "string"
					? args.account_id
					: principal.accountId;
			return JSON.stringify(
				await runSearch(query, accountId, visibleOps, dispatcher, principal),
				null,
				2,
			);
		},
	};
}

export function fetchTool(
	visibleOps: OperationDef[],
	idGets: Readonly<Record<string, string>>,
	execute: OperationExecutor,
	copy?: SearchFetchToolCopy,
): BuiltinTool {
	return {
		definition: { ...FETCH_TOOL, ...copy },
		call: async (args) => {
			const id = typeof args.id === "string" ? args.id : "";
			const operation = fetchOperation(id, visibleOps, idGets);
			if (!operation) {
				throw new WhopMcpError(
					"invalid_input",
					`No fetchable resource for id "${id}". Use an id returned by search.`,
				);
			}
			const body = await execute(
				operation,
				{ [recordParam(operation)]: id },
				undefined,
				{ via: "fetch" },
				{ verbose: true },
			);
			const text = JSON.stringify(
				{
					id,
					title: id,
					text: JSON.stringify(body, null, 2),
					url: "https://whop.com/dashboard",
				},
				null,
				2,
			);
			return { text, operation, body };
		},
	};
}

export function searchFetchTools(
	visibleOps: OperationDef[],
	idGets: Readonly<Record<string, string>>,
	dispatcher: Dispatcher,
	execute: OperationExecutor,
	principal: PrincipalContext,
): BuiltinTool[] {
	return [
		searchTool(visibleOps, dispatcher, principal),
		fetchTool(visibleOps, idGets, execute),
	];
}
