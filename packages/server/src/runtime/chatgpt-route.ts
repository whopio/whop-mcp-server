import {
	CHATGPT_ADDITIVE_WRITES,
	CHATGPT_OPEN_WORLD_OPERATIONS,
	CHATGPT_OPEN_WORLD_TAGS,
	CHATGPT_REMOVED_INPUTS,
	CHATGPT_TOOLS,
} from "../policy/chatgpt.ts";
import { operationKey } from "../policy/surfaces.ts";
import type { PrincipalContext } from "../policy/types.ts";
import type {
	JsonSchema,
	OperationDef,
	ToolAnnotations,
} from "../registry/types.ts";
import {
	type BuiltinTool,
	type ToolDefinition,
	validateToolArgs,
} from "./builtin-tool.ts";
import { chatgptUploadTools } from "./chatgpt-upload.ts";
import { fetchTool, searchTool } from "./search-fetch.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { type DocsOptions, docsSearchTool } from "./docs.ts";
import { WhopMcpError } from "./errors.ts";
import type { OperationExecutor } from "./operation-tools.ts";
import {
	restrictedFieldsIn,
	withoutRestrictedProperties,
} from "./redaction.ts";

const COMPANY_FORMATION_PAGE = "https://whop.com/form-company";

// Write tools act on the first call, and OpenAI wants a person to confirm
// irreversible actions. The tools flagged confirmationRequired say so here, and
// the instructions cover the rest.
const CONSEQUENTIAL_DESCRIPTION =
	"This tool acts on the first call. Tell the user what will happen and get their explicit yes before calling it.";

// OpenAI says to keep the most important details in the first 512 characters,
// so confirmation and unavailable actions come right after the header.
export const CHATGPT_INSTRUCTIONS = [
	"Consequential tools (anything that costs money, goes live, affects other people, or can't be undone) act on the first call, so never call one just to see a preview. Tell the user what will happen, get their explicit yes, then call it.",
	"This connection cannot issue refunds, charge saved cards, create invoices or send payouts: say so, offer no workaround. Tell the user they can do it in their Whop dashboard.",
	"Do not volunteer customers' email addresses, phone numbers, postal addresses, IP addresses or card or bank details. Include one when the user asks for it or needs it to tell two customers apart.",
] as const;

export const CHATGPT_BUILTINS = {
	search: {
		name: "search",
		description:
			"Matches a keyword against the newest public Whop marketplace listings and, by payment ID or status, recent payments across the signed-in person's businesses. Use this when someone needs the ID of a marketplace product or a recent payment. It takes no business, so it cannot look inside one business.",
	},
	fetch: {
		name: "fetch",
		description:
			"Gets the full record for one Whop ID, such as a product, variant, payment, membership, member or user. Use this when someone has a record's ID and needs its details.",
	},
	connection_status: {
		name: "get_connection_status",
		description:
			"Returns details of this connection: who is signed in, the selected business, the permission level and the tools available. Use this when someone asks which login or business is connected, or why something is unavailable. It never returns credentials.",
	},
	docs_search: {
		name: "search_docs",
		description:
			"Searches the Whop documentation at docs.whop.com, including guides, reference pages and product help, and returns matching excerpts with links. Use this when someone asks how something on Whop works or how to do it.",
	},
	upload: {
		name: "upload_file",
		description:
			"Copies a ChatGPT file to private Whop storage. Use this when the user wants to upload an attachment or a generated file, including a build ZIP. Returns a Whop file ID and SHA-256 checksum. Check the file is ready before using its ID. Maximum 50 MiB.",
	},
	company_formation: {
		name: "get_company_formation_link",
		description:
			"Returns the link to Whop's company formation page for a business, where the person enters their own details to form an LLC or C-Corp. Use this when someone wants to form a company for their business. It collects no personal data and files nothing itself.",
	},
} as const;

const SEARCH_FETCH_ANNOTATIONS: ToolDefinition["annotations"] = {
	readOnlyHint: true,
	destructiveHint: false,
	openWorldHint: true,
};

export const CHATGPT_BUILTIN_NAMES: readonly string[] = Object.values(
	CHATGPT_BUILTINS,
).map((tool) => tool.name);

export function chatgptAnnotations(operation: OperationDef): ToolAnnotations {
	const key = operationKey(operation);
	const readOnly = operation.annotations.readOnlyHint;
	return {
		...operation.annotations,
		destructiveHint:
			!readOnly &&
			(operation.annotations.destructiveHint ||
				!CHATGPT_ADDITIVE_WRITES.has(key)),
		openWorldHint:
			operation.annotations.openWorldHint ||
			(!readOnly &&
				(CHATGPT_OPEN_WORLD_TAGS.has(operation.tag) ||
					CHATGPT_OPEN_WORLD_OPERATIONS.has(key))),
	};
}

function withoutInput(
	schema: JsonSchema,
	[name, ...rest]: readonly string[],
	parentDescription: string | undefined,
): JsonSchema {
	const property = schema.properties?.[name];
	if (!property) return schema;
	const properties = { ...schema.properties };
	if (rest.length > 0) {
		properties[name] = withoutInput(property, rest, parentDescription);
		return { ...schema, properties };
	}
	delete properties[name];
	return {
		...schema,
		...(parentDescription ? { description: parentDescription } : {}),
		properties,
		...(schema.required
			? { required: schema.required.filter((entry) => entry !== name) }
			: {}),
	};
}

function stripRemovedInputs(schema: JsonSchema, key: string): JsonSchema {
	return (CHATGPT_REMOVED_INPUTS[key] ?? []).reduce(
		(current, removed) =>
			withoutInput(current, removed.path, removed.parentDescription),
		withoutRestrictedProperties(schema),
	);
}

/**
 * Operations as served on the ChatGPT route: with ChatGPT descriptions and
 * hints, and without removed inputs. They keep their registry names for audits
 * and attribution and are listed under their verb names like on /mcp.
 */
export function chatgptOperations(operations: OperationDef[]): OperationDef[] {
	return operations.flatMap((operation) => {
		const key = operationKey(operation);
		const description = CHATGPT_TOOLS[key];
		if (!description) return [];
		return [
			{
				...operation,
				description: operation.safety.confirmationRequired
					? `${description}\n\n${CONSEQUENTIAL_DESCRIPTION}`
					: description,
				inputSchema: stripRemovedInputs(operation.inputSchema, key),
				...(operation.bodySchema
					? { bodySchema: stripRemovedInputs(operation.bodySchema, key) }
					: {}),
				annotations: chatgptAnnotations(operation),
			},
		];
	});
}

function sends(args: unknown, path: readonly string[]): boolean {
	let value = args;
	for (const name of path) {
		if (
			value === null ||
			typeof value !== "object" ||
			!Object.hasOwn(value, name)
		) {
			return false;
		}
		value = (value as Record<string, unknown>)[name];
	}
	return true;
}

export function rejectRemovedInputs(
	operation: OperationDef,
	args: Record<string, unknown>,
): void {
	const fields = [...restrictedFieldsIn(args)].sort();
	if (fields.length > 0) {
		throw new WhopMcpError(
			"invalid_input",
			`${operation.toolName} does not take ${fields.join(", ")} on this connection, so nothing was sent. Call it again without ${fields.length > 1 ? "those fields" : "that field"}. The user can enter the information themselves on whop.com.`,
		);
	}
	for (const removed of CHATGPT_REMOVED_INPUTS[operationKey(operation)] ?? []) {
		if (sends(args, removed.path)) {
			throw new WhopMcpError(
				"invalid_input",
				`${operation.toolName} does not take ${removed.path.join(".")} on this connection, so nothing was sent. Call it again without that field. ${removed.instead}`,
			);
		}
	}
}

function companyFormationLinkTool(principal: PrincipalContext): BuiltinTool {
	const definition: ToolDefinition = {
		name: CHATGPT_BUILTINS.company_formation.name,
		description: CHATGPT_BUILTINS.company_formation.description,
		inputSchema: {
			type: "object",
			properties: {
				account_id: {
					type: "string",
					pattern: "^biz_[A-Za-z0-9]+$",
					description: "The business to form a company for, as its biz_ ID.",
				},
			},
			required: ["account_id"],
			additionalProperties: false,
		},
		annotations: {
			title: "Get company formation link",
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
	};
	return {
		definition,
		call: async (args) => {
			validateToolArgs(definition, args);
			const accountId = args.account_id as string;
			if (principal.accountId && principal.accountId !== accountId) {
				throw new WhopMcpError(
					"account_mismatch",
					`This connection is bound to account ${principal.accountId}; input "account_id" references ${accountId}.`,
				);
			}
			return JSON.stringify(
				{
					url: `${COMPANY_FORMATION_PAGE}/${accountId}`,
					message:
						"The person completes company formation themselves on Whop at this link; nothing was filed or submitted from here.",
				},
				null,
				2,
			);
		},
	};
}

function connectionStatusTool(
	principal: PrincipalContext,
	operations: OperationDef[],
	listedToolCount: () => number,
): BuiltinTool {
	const byGroup: Record<string, number> = {};
	for (const op of operations) {
		byGroup[op.group] = (byGroup[op.group] ?? 0) + 1;
	}
	return {
		definition: {
			name: CHATGPT_BUILTINS.connection_status.name,
			description: CHATGPT_BUILTINS.connection_status.description,
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			annotations: {
				title: "Get connection status",
				readOnlyHint: true,
				destructiveHint: false,
				openWorldHint: false,
			},
		},
		call: async () =>
			JSON.stringify(
				{
					user_name: principal.userName ?? null,
					account_id: principal.accountId,
					account_title: principal.accountTitle ?? null,
					permission_profile: principal.permissionProfile,
					tool_count: listedToolCount(),
					tool_categories: byGroup,
				},
				null,
				2,
			),
	};
}

export interface ChatgptBuiltinsOptions {
	operations: OperationDef[];
	idGets: Readonly<Record<string, string>>;
	dispatcher: Dispatcher;
	executeOperation: OperationExecutor;
	principal: PrincipalContext;
	searchAndFetch?: boolean;
	docs?: DocsOptions;
}

export function chatgptBuiltins({
	operations,
	idGets,
	dispatcher,
	executeOperation,
	principal,
	searchAndFetch,
	docs,
}: ChatgptBuiltinsOptions): BuiltinTool[] {
	const searchFetch = searchAndFetch
		? [
				searchTool(operations, dispatcher, principal, {
					takesAccount: false,
					copy: {
						...CHATGPT_BUILTINS.search,
						annotations: { ...SEARCH_FETCH_ANNOTATIONS, title: "Search" },
					},
				}),
				fetchTool(operations, idGets, executeOperation, {
					...CHATGPT_BUILTINS.fetch,
					annotations: { ...SEARCH_FETCH_ANNOTATIONS, title: "Fetch" },
				}),
			]
		: [];
	const docsSearch = docs
		? [
				docsSearchTool({
					...docs,
					copy: {
						...CHATGPT_BUILTINS.docs_search,
						annotations: { title: "Search docs" },
					},
					withDocsQuery: false,
				}),
			]
		: [];
	const builtins: BuiltinTool[] = [
		...chatgptUploadTools(
			operations,
			executeOperation,
			CHATGPT_BUILTINS.upload,
		),
		...searchFetch,
		connectionStatusTool(
			principal,
			operations,
			() => operations.length + builtins.length,
		),
		...docsSearch,
		companyFormationLinkTool(principal),
	];
	return builtins;
}
