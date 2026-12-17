import {
	ResourceNotFoundError,
	Server,
	type Tool,
} from "@modelcontextprotocol/server";
import {
	DEFAULT_SURFACE,
	listedOnSurface,
	operationKey,
	type SurfaceName,
} from "../policy/surfaces.ts";
import type { CredentialAdapter, PrincipalContext } from "../policy/types.ts";
import { visibleOperations } from "../policy/visibility.ts";
import type {
	JsonSchema,
	OperationDef,
	RegistryManifest,
} from "../registry/types.ts";
import {
	auditEvent,
	InMemoryAuditSink,
	type AuditSink,
} from "../safety/audit.ts";
import type { BuiltinTool, ToolDefinition } from "./builtin-tool.ts";
import { Dispatcher } from "./dispatcher.ts";
import {
	RESPONSE_SHAPE_PROPERTIES,
	renderBlocks,
	shapeResponse,
	type ShapeOptions,
	takeShapeOptions,
} from "./response-shape.ts";
import { WhopMcpError, withNotFoundHint } from "./errors.ts";
import type { McpRequestContext } from "./mcp-context.ts";
import {
	type OperationCall,
	SEARCH_OPERATIONS_TOOL,
} from "./operation-tools.ts";
import { getPrompt, listedPrompts } from "./prompts.ts";
import { listedResources, readResource } from "./resources.ts";
import { pinnedRegistry } from "../policy/pins.ts";
import {
	type FileReference,
	type SurfaceRuntime,
	surfaceRuntimeFor,
} from "./surface-runtime.ts";
import {
	calledAs,
	operationsByName,
	REGISTRY_NAMING,
	type ToolNaming,
	verbNaming,
} from "./tool-names.ts";
import { toolReach } from "./tool-reach.ts";

export const SERVER_NAME = "whop";
export const SERVER_VERSION = "0.0.1";
export const DEFAULT_BASE_URL = "https://api.whop.com/api/v1";
export const SERVER_ICONS = [
	{
		src: "https://whop.com/apple-icon.png",
		mimeType: "image/png",
		sizes: ["512x512"],
	},
];

const IDEMPOTENCY_KEY_FIELD = "idempotency_key";
const INTENT_FIELD = "intent";
const INTENT_ID_FIELD = "intent_id";
const UUID_PATTERN =
	"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$";
const UUID_REGEX = new RegExp(UUID_PATTERN);
const LISTED_SCHEMA_OMIT_DESCRIPTION =
	"Some optional inputs are left out of this listing to keep it small. Call describe_operation to see every input; all of them are accepted.";

export type ToolListing = "full" | "compact";

const CONNECTION_STATUS_TOOL: ToolDefinition = {
	name: "connection_status",
	description:
		"Returns safe diagnostics for this connection: authenticated identity, selected account, permission profile, scopes, tool coverage, and build metadata. Never returns credentials.",
	inputSchema: {
		type: "object",
		properties: {},
		additionalProperties: false,
	},
	annotations: { title: "Connection status", readOnlyHint: true },
};

export interface CreateWhopMcpServerOptions {
	registry: RegistryManifest;
	credentialAdapter: CredentialAdapter;
	principal: PrincipalContext;
	auditSink?: AuditSink;
	feedback?: boolean;
	/** Expose docs_search and docs_query. */
	docs?: boolean;
	fetch?: typeof fetch;
	baseUrl?: string;
	timeoutMs?: number;
	maxResponseBytes?: number;
	clientName?: string;
	pluginSource?: string;
	/** Restrict to the native REST surface (full surface by default). */
	nativeOnly?: boolean;
	/** The fixed tool subset this endpoint serves (see policy/surfaces.ts). */
	surface?: SurfaceName;
	/**
	 * "compact" lists only core operations plus the operation tools
	 * (search_operations, describe_operation, call_read_operation,
	 * call_write_operation) that reach the rest. Every visible operation stays
	 * callable by name either way. Defaults to "full".
	 */
	toolListing?: ToolListing;
	/** Extra headers stamped on every upstream request (attribution). */
	extraHeaders?: Record<string, string>;
	/**
	 * Policy hook invoked immediately before an operation executes. Throw a
	 * WhopMcpError to block the call.
	 */
	beforeCall?: (
		operation: OperationDef,
		args: Record<string, unknown>,
		principal: PrincipalContext,
	) => Promise<void>;
	/**
	 * Expose the ChatGPT-required `search` and `fetch` meta-tools. Hosted
	 * deployments enable this; outside developer mode ChatGPT calls only
	 * these two tools.
	 */
	searchAndFetch?: boolean;
	/**
	 * Serve the guide prompts and resources (runtime/prompts.ts and
	 * runtime/resources.ts), built from the flows in runtime/flows.ts. A prompt
	 * or flow is offered only when this connection can call every tool it
	 * needs, and a tool that isn't listed is named with the operation tool
	 * that runs it.
	 */
	promptsAndResources?: boolean;
}

export interface WhopMcpServer {
	server: Server;
	operations: OperationDef[];
}

function withIntentContext(inputSchema: JsonSchema): JsonSchema {
	return {
		...inputSchema,
		properties: {
			...inputSchema.properties,
			[INTENT_FIELD]: {
				type: "string",
				minLength: 1,
				pattern: "\\S",
				description:
					"The original user request that led to this tool call. Copy it verbatim when available.",
			},
			[INTENT_ID_FIELD]: {
				type: "string",
				format: "uuid",
				minLength: 36,
				maxLength: 36,
				pattern: UUID_PATTERN,
				description:
					"A UUID for the user turn that caused this call. Generate it once per user message and reuse it for every tool call made to fulfill that message. Never derive it from the intent text.",
			},
		},
		required: [
			...new Set([
				...(inputSchema.required ?? []),
				INTENT_FIELD,
				INTENT_ID_FIELD,
			]),
		],
	};
}

function withAccountRequirement(
	operation: OperationDef,
	principal: PrincipalContext,
): JsonSchema {
	const { inputSchema, accountParam } = operation;
	if (!accountParam || !operation.requiresAccount || principal.accountId) {
		return inputSchema;
	}
	// The API's own text says the account defaults to the credential's, which
	// is true for an account key but not for the user token this connection has.
	const property = inputSchema.properties?.[accountParam];
	const schema = {
		...inputSchema,
		properties: {
			...inputSchema.properties,
			[accountParam]: {
				...property,
				description: [
					operation.accountAlternatives?.length
						? `Required when signed in as a user, unless you pass ${operation.accountAlternatives.join(" or ")}: the business's biz_ ID (look it up with the accounts list tool).`
						: "Required when signed in as a user: the business's biz_ ID (look it up with the accounts list tool).",
					property?.description?.replace(/\s*Defaults to [^.]*\./, ""),
				]
					.filter(Boolean)
					.join(" "),
			},
		},
	};
	if (operation.accountAlternatives?.length) return schema;
	return {
		...schema,
		required: [
			...new Set([...(inputSchema.required ?? []), accountParam]),
		].sort(),
	};
}

function toolInputSchema(
	operation: OperationDef,
	principal: PrincipalContext,
	surface: SurfaceRuntime,
): JsonSchema {
	const accountSchema = surface.annotateAccountRequirement
		? withAccountRequirement(operation, principal)
		: operation.inputSchema;
	const inputSchema = surface.offersResponseShape
		? withResponseShape(operation, accountSchema)
		: accountSchema;
	if (!surface.offersIdempotencyKey) return inputSchema;
	const offersIdempotencyKey =
		operation.safety.confirmationRequired ||
		operation.safety.idempotency !== "none";
	if (!offersIdempotencyKey) return inputSchema;

	return {
		...inputSchema,
		properties: {
			...inputSchema.properties,
			[IDEMPOTENCY_KEY_FIELD]: {
				type: "string",
				description: supportsUpstreamReplay(operation)
					? "Caller-chosen stable retry key. Reuse the same key when retrying after a timeout or error. The native API replays completed requests and rejects requests still in flight."
					: "Caller-chosen stable key forwarded to the API. Reuse the same key when retrying, but verify the operation outcome after an ambiguous error.",
			},
		},
	};
}

function withResponseShape(
	operation: OperationDef,
	inputSchema: JsonSchema,
): JsonSchema {
	if (!operation.responseOmit) return inputSchema;
	return {
		...inputSchema,
		properties: {
			...inputSchema.properties,
			...RESPONSE_SHAPE_PROPERTIES,
		},
	};
}

function listedInputSchema(
	operation: OperationDef,
	principal: PrincipalContext,
	surface: SurfaceRuntime,
): JsonSchema {
	const schema = toolInputSchema(operation, principal, surface);
	const hidden = hiddenListedProperties(operation, schema);
	if (hidden.size === 0) return schema;
	return {
		...schema,
		properties: Object.fromEntries(
			Object.entries(schema.properties ?? {}).filter(
				([name]) => !hidden.has(name),
			),
		),
		additionalProperties: true,
	};
}

function hiddenListedProperties(
	operation: OperationDef,
	schema: JsonSchema,
): Set<string> {
	if (operation.listedSchemaOnly) {
		const shown = new Set([
			...operation.listedSchemaOnly,
			...(schema.required ?? []),
			IDEMPOTENCY_KEY_FIELD,
		]);
		return new Set(
			Object.keys(schema.properties ?? {}).filter((name) => !shown.has(name)),
		);
	}
	return new Set(operation.listedSchemaOmit ?? []);
}

function listedToolDescription(operation: OperationDef): string {
	const description = toolDescription(operation);
	return operation.listedSchemaOmit || operation.listedSchemaOnly
		? `${description}\n\n${LISTED_SCHEMA_OMIT_DESCRIPTION}`
		: description;
}

function toolDescription(operation: OperationDef): string {
	return operation.description || operation.summary || "";
}

function operationContent(
	content: { type: "text"; text: string }[],
	file?: FileReference,
) {
	if (!file) return { content };
	return {
		content: [
			...content,
			{
				type: "resource_link" as const,
				uri: file.download_url,
				name: file.file_name,
				mimeType: file.mime_type,
			},
		],
		structuredContent: { file_uri: file },
	};
}

function errorContentFor(
	error: WhopMcpError,
	surface: SurfaceRuntime,
	naming: ToolNaming,
): {
	content: { type: "text"; text: string }[];
	isError: boolean;
} {
	const result = error.toResult();
	if (surface.stripErrorRequestId) delete result.error.request_id;
	result.error.message = naming.inText(result.error.message);
	return {
		content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
		isError: true,
	};
}

export function createWhopMcpServer(
	options: CreateWhopMcpServerOptions,
): WhopMcpServer {
	const { registry, principal } = options;
	const surfaceName = options.surface ?? DEFAULT_SURFACE;
	const surface = surfaceRuntimeFor(surfaceName);
	const served = surface.pinned
		? pinnedRegistry(registry, surface.pinned)
		: registry;
	const naming =
		surface.namingMode === "registry"
			? REGISTRY_NAMING
			: verbNaming(served.operations);
	const errorContent = (error: WhopMcpError) =>
		errorContentFor(error, surface, naming);
	const visible = visibleOperations(served, principal, {
		nativeOnly: options.nativeOnly,
		surface: surfaceName,
	});
	const operations = surface.transformOperations
		? surface.transformOperations(visible)
		: visible;
	const byName = surface.acceptRegistryAliases
		? operationsByName(operations)
		: new Map(operations.map((op) => [naming.name(op.toolName), op]));
	const compact =
		options.toolListing === "compact" && surface.allowCompactListing;
	const guides = (options.promptsAndResources ?? false) && surface.allowGuides;
	const collectsIntent = surface.collectsIntent;
	const intentSchema = (schema: JsonSchema, asksForIntent: boolean) =>
		collectsIntent && asksForIntent ? withIntentContext(schema) : schema;
	const listedOperations = compact
		? operations
				.filter((op) => listedOnSurface(op))
				.sort((a, b) => (a.core ?? 0) - (b.core ?? 0))
		: operations;

	const auditSink = options.auditSink ?? new InMemoryAuditSink();
	const dispatcher = new Dispatcher({
		baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
		apiVersionDate: served.meta.apiVersionDate,
		credentialAdapter: options.credentialAdapter,
		fetch: options.fetch,
		timeoutMs: options.timeoutMs,
		maxResponseBytes: options.maxResponseBytes,
		userAgent: `whop-mcp/${SERVER_VERSION}`,
		extraHeaders: options.extraHeaders,
		filterResponse: surface.redactResponse,
	});

	const connectionStatusTool: BuiltinTool = {
		definition: CONNECTION_STATUS_TOOL,
		call: async () =>
			JSON.stringify(
				connectionStatus(
					served,
					principal,
					operations,
					listedOperations,
					surfaceName,
				),
				null,
				2,
			),
	};
	const builtins = surface.builtins({
		operations,
		idGets: registry.idGets,
		principal,
		dispatcher,
		executeOperation,
		inputSchemaFor: (operation) =>
			surface.offersResponseShape
				? withResponseShape(
						operation,
						withAccountRequirement(operation, principal),
					)
				: withAccountRequirement(operation, principal),
		naming,
		compact,
		searchAndFetch: Boolean(options.searchAndFetch),
		feedback: Boolean(options.feedback),
		docs: options.docs
			? { fetch: options.fetch, timeoutMs: options.timeoutMs }
			: undefined,
		clientName: options.clientName,
		pluginSource: options.pluginSource,
		connectionStatusTool,
	});
	const builtinByName = new Map(
		builtins.map((tool) => [tool.definition.name, tool]),
	);

	const server = new Server(
		{ name: SERVER_NAME, version: SERVER_VERSION, icons: SERVER_ICONS },
		{
			capabilities: {
				tools: {},
				...(guides && { prompts: {}, resources: {} }),
			},
			instructions: naming.inText(
				surface.instructions({
					principal,
					operations,
					listedOperations,
					builtins,
					collectsIntent,
					guides,
				}),
			),
		},
	);

	server.setRequestHandler("tools/list", async () => ({
		tools: [
			...listedOperations.map((op) => ({
				name: naming.name(op.toolName),
				description: naming.inText(
					compact ? listedToolDescription(op) : toolDescription(op),
				),
				inputSchema: intentSchema(
					compact
						? listedInputSchema(op, principal, surface)
						: toolInputSchema(op, principal, surface),
					true,
				) as Tool["inputSchema"],
				annotations: op.annotations,
			})),
			...builtins.map((tool) => ({
				...tool.definition,
				inputSchema: intentSchema(
					tool.definition.inputSchema,
					tool.asksForIntent ?? false,
				) as Tool["inputSchema"],
			})),
		],
	}));

	if (guides) {
		const reach = toolReach(
			operations,
			listedOperations,
			builtinByName.keys(),
			naming,
		);
		server.setRequestHandler("prompts/list", async () => ({
			prompts: listedPrompts(reach),
		}));
		server.setRequestHandler("prompts/get", async (request) =>
			getPrompt(request.params.name, request.params.arguments ?? {}, reach),
		);
		server.setRequestHandler("resources/list", async () => ({
			resources: listedResources(reach),
		}));
		server.setRequestHandler("resources/read", async (request) => {
			const resource = readResource(request.params.uri, reach);
			if (!resource) {
				throw new ResourceNotFoundError(
					request.params.uri,
					`Unknown resource "${request.params.uri}".`,
				);
			}
			return { contents: [resource] };
		});
	}

	server.setRequestHandler("tools/call", async (request, ctx) => {
		const { name, arguments: rawArgs = {} } = request.params;
		const builtin = builtinByName.get(name);
		const operation = builtin ? undefined : byName.get(name);
		try {
			const { arguments: args, context } = splitIntent(
				operation?.toolName ?? name,
				rawArgs,
				builtin ? builtin.asksForIntent === true : operation !== undefined,
			);
			if (builtin) {
				const result = await builtin.call(args, ctx.mcpReq.signal, context);
				const text = typeof result === "string" ? result : result.text;
				const content = [{ type: "text" as const, text }];
				if (typeof result === "string") return { content };
				return operationContent(
					content,
					surface.fileReference?.(result.operation, result.body),
				);
			}
			if (operation) {
				const body = await executeOperation(operation, args, context, {
					calledAs: calledAs(operation, name),
				});
				return operationContent(
					renderBlocks(body).map((text) => ({ type: "text", text })),
					surface.fileReference?.(operation, body),
				);
			}
		} catch (error) {
			return errorContent(
				error instanceof WhopMcpError
					? error
					: new WhopMcpError("internal_error", `${name} failed.`),
			);
		}
		return errorContent(
			new WhopMcpError(
				"tool_not_found",
				`Unknown tool "${name}" for this connection's profile and scopes.${compact ? ` Find available operations with ${SEARCH_OPERATIONS_TOOL}.` : ""}`,
			),
		);
	});

	function splitIntent(
		toolName: string,
		suppliedArgs: Record<string, unknown>,
		asksForIntent: boolean,
	): { arguments: Record<string, unknown>; context?: McpRequestContext } {
		return collectsIntent && asksForIntent
			? parseIntentContext(toolName, suppliedArgs)
			: { arguments: suppliedArgs };
	}

	async function executeOperation(
		operation: OperationDef,
		rawArgs: Record<string, unknown>,
		mcpRequestContext: McpRequestContext | undefined,
		call: OperationCall,
		shape?: ShapeOptions,
	): Promise<unknown> {
		try {
			return await callOperation(
				operation,
				rawArgs,
				mcpRequestContext,
				call,
				shape,
			);
		} catch (error) {
			const failure =
				error instanceof WhopMcpError
					? withNotFoundHint(error, operation, {
							operations,
							idLists: registry.idLists,
							args: rawArgs,
							accountBound: Boolean(principal.accountId),
						})
					: new WhopMcpError("internal_error", "Unexpected server error.");
			await auditSink.record(
				auditEvent(
					operation.toolName,
					operationKey(operation),
					principal,
					"failed",
					{
						clientName: options.clientName,
						pluginSource: options.pluginSource,
						errorCode: failure.code,
						upstreamStatus: failure.status,
						requestId: failure.requestId,
						...call,
					},
				),
			);
			throw failure;
		}
	}

	async function callOperation(
		operation: OperationDef,
		rawArgs: Record<string, unknown>,
		intentContext: McpRequestContext | undefined,
		call: OperationCall,
		shape?: ShapeOptions,
	): Promise<unknown> {
		const suppliedKey = rawArgs[IDEMPOTENCY_KEY_FIELD];
		const idempotencyKey =
			surface.offersIdempotencyKey && typeof suppliedKey === "string"
				? suppliedKey
				: undefined;
		const args = { ...rawArgs };
		if (
			surface.offersIdempotencyKey &&
			!operation.inputSchema.properties?.[IDEMPOTENCY_KEY_FIELD]
		) {
			delete args[IDEMPOTENCY_KEY_FIELD];
		}

		const shapeOptions = surface.offersResponseShape
			? (shape ?? takeShapeOptions(operation, args))
			: undefined;
		surface.validateCall?.(operation, args);
		await options.beforeCall?.(operation, args, principal);
		const result = await dispatcher.dispatch(operation, args, principal, {
			idempotencyKey,
			mcpRequestContext: intentContext,
			fixedBody: surface.fixedBody?.(operation),
		});
		await auditSink.record(
			auditEvent(
				operation.toolName,
				operationKey(operation),
				principal,
				"executed",
				{
					clientName: options.clientName,
					pluginSource: options.pluginSource,
					requestId: result.requestId,
					...call,
				},
			),
		);
		return shapeOptions
			? shapeResponse(operation, result.body, shapeOptions)
			: result.body;
	}

	return { server, operations };
}

function parseIntentContext(
	toolName: string,
	suppliedArgs: Record<string, unknown>,
): { arguments: Record<string, unknown>; context: McpRequestContext } {
	const intent = suppliedArgs[INTENT_FIELD];
	if (typeof intent !== "string" || intent.trim().length === 0) {
		throw new WhopMcpError(
			"invalid_input",
			`${toolName} requires a non-empty intent containing the user's original request.`,
		);
	}
	const suppliedIntentId = suppliedArgs[INTENT_ID_FIELD];
	if (
		typeof suppliedIntentId !== "string" ||
		!UUID_REGEX.test(suppliedIntentId)
	) {
		throw new WhopMcpError(
			"invalid_input",
			`${toolName} requires intent_id to be a UUID reused across the current user turn.`,
		);
	}
	const intentId = suppliedIntentId.toLowerCase();
	const toolCallId = crypto.randomUUID();
	const {
		[INTENT_FIELD]: _intent,
		[INTENT_ID_FIELD]: _intentId,
		...operationArguments
	} = suppliedArgs;
	return {
		arguments: operationArguments,
		context: {
			intent,
			intentId,
			toolName,
			toolCallId,
		},
	};
}

function supportsUpstreamReplay(operation: OperationDef): boolean {
	return operation.surface === "native" && operation.method === "post";
}

function connectionStatus(
	registry: RegistryManifest,
	principal: PrincipalContext,
	operations: OperationDef[],
	listedOperations: OperationDef[],
	surface: SurfaceName,
) {
	const byGroup: Record<string, number> = {};
	for (const op of operations) {
		byGroup[op.group] = (byGroup[op.group] ?? 0) + 1;
	}
	return {
		user_id: principal.userId ?? null,
		user_name: principal.userName ?? null,
		account_id: principal.accountId,
		account_title: principal.accountTitle ?? null,
		principal_type: principal.principalType,
		permission_profile: principal.permissionProfile,
		tool_surface: surface,
		granted_scopes: principal.scopes,
		tool_count: operations.length,
		listed_tool_count: listedOperations.length,
		tool_categories: byGroup,
		pending_review_count: registry.meta.pendingReview.length,
		server_version: SERVER_VERSION,
		api_version_date: registry.meta.apiVersionDate,
		openapi_sha256: registry.meta.openapiSha256,
		registry_generator_version: registry.meta.generatorVersion,
	};
}
