import { CHATGPT_SERVER } from "../policy/chatgpt.ts";
import { GEMINI_V1_SERVER } from "../policy/gemini.ts";
import type { PinnedServer } from "../policy/pins.ts";
import type { SurfaceName } from "../policy/surfaces.ts";
import type { PrincipalContext } from "../policy/types.ts";
import type { JsonSchema, OperationDef } from "../registry/types.ts";
import type { BuiltinTool } from "./builtin-tool.ts";
import { searchFetchTools } from "./search-fetch.ts";
import {
	CHATGPT_BUILTINS,
	CHATGPT_INSTRUCTIONS,
	chatgptBuiltins,
	chatgptOperations,
	rejectRemovedInputs,
} from "./chatgpt-route.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { type DocsOptions, docsTools } from "./docs.ts";
import { feedbackTools } from "./feedback.ts";
import {
	GEMINI_INSTRUCTIONS,
	geminiFixedBody,
	geminiOperations,
	geminiValidateCall,
} from "./gemini-route.ts";
import { type OperationExecutor, operationTools } from "./operation-tools.ts";
import { omitPath } from "./response-shape.ts";
import { withoutHiddenFields } from "./redaction.ts";
import type { ToolNaming } from "./tool-names.ts";

export interface SurfaceBuiltinsContext {
	operations: OperationDef[];
	idGets: Readonly<Record<string, string>>;
	principal: PrincipalContext;
	dispatcher: Dispatcher;
	executeOperation: OperationExecutor;
	inputSchemaFor: (operation: OperationDef) => JsonSchema;
	naming: ToolNaming;
	compact: boolean;
	searchAndFetch: boolean;
	feedback: boolean;
	docs?: DocsOptions;
	clientName?: string;
	pluginSource?: string;
	connectionStatusTool: BuiltinTool;
}

export interface SurfaceInstructionsContext {
	principal: PrincipalContext;
	operations: OperationDef[];
	listedOperations: OperationDef[];
	builtins: BuiltinTool[];
	collectsIntent: boolean;
	guides: boolean;
}

export interface FileReference {
	download_url: string;
	file_id: string;
	file_name: string;
	mime_type: string;
}

export interface SurfaceRuntime {
	readonly namingMode: "verb" | "registry";
	readonly acceptRegistryAliases: boolean;
	readonly allowCompactListing: boolean;
	readonly allowGuides: boolean;
	readonly collectsIntent: boolean;
	readonly offersIdempotencyKey: boolean;
	readonly offersResponseShape: boolean;
	readonly annotateAccountRequirement: boolean;
	readonly stripErrorRequestId: boolean;
	readonly redactResponse?: (body: unknown, operation: OperationDef) => unknown;
	fileReference?(
		operation: OperationDef,
		body: unknown,
	): FileReference | undefined;
	transformOperations?(operations: OperationDef[]): OperationDef[];
	validateCall?(operation: OperationDef, args: Record<string, unknown>): void;
	fixedBody?(operation: OperationDef): Record<string, unknown> | undefined;
	/** A server pinned to one API version for a listing that a third party snapshotted or reviewed. */
	readonly pinned?: PinnedServer;
	builtins(ctx: SurfaceBuiltinsContext): BuiltinTool[];
	instructions(ctx: SurfaceInstructionsContext): string;
}

const GUIDES_INSTRUCTION =
	"Step-by-step guides for common Whop workflows are resources under whop://guides/. whop://guides/finding-tools shows how to reach operations that aren't in the tool list.";

const PLATFORM_TRENDS_INSTRUCTION =
	"For market questions about all of Whop (top industries, niches or categories, what grows fastest), call stats_reports_platform_trends: public data, no account needed.";

function formatInstructions(
	ctx: SurfaceInstructionsContext,
	options: {
		extra?: readonly string[];
		connectionStatusName?: string;
		countBuiltins?: boolean;
	} = {},
): string {
	const {
		principal,
		operations,
		listedOperations,
		builtins,
		collectsIntent,
		guides,
	} = ctx;
	const toolCount = options.countBuiltins
		? `${listedOperations.length + builtins.length} tools`
		: listedOperations.length === operations.length
			? `${operations.length} tools`
			: `${listedOperations.length} operations listed as tools, ${operations.length} callable`;
	const statusLine = options.connectionStatusName
		? `Call ${options.connectionStatusName} to see the signed-in user, account, permission profile, and tool coverage.`
		: "Call connection_status to see the authenticated identity, account, scopes, and tool coverage.";
	return [
		`Whop MCP server. This connection is authenticated as ${
			principal.accountId
				? `account ${principal.accountId}`
				: "the user, across every business they can act on"
		} with the "${principal.permissionProfile}" permission profile (${toolCount}).`,
		...(options.extra ?? []),
		principal.accountId
			? "Account binding is enforced server-side: input referencing a different account is rejected. Switching accounts requires the user to reconnect."
			: "Pick the context per call from what the user asks for: pass account_id/company_id when they mean a specific business (find it with accounts_list if they name it), and pass no account or user filter for questions about the user themselves, like the memberships they own across all of Whop.",
		...(collectsIntent
			? [
					"For each user message, generate one UUID intent_id and reuse it for every tool call that asks for intent_id while fulfilling that message. Copy the original user request into intent. Both fields are attribution metadata and are not sent as Whop API arguments.",
				]
			: []),
		...(operations.some((op) => op.toolName === "stats_reports_platform_trends")
			? [PLATFORM_TRENDS_INSTRUCTION]
			: []),
		...builtins.flatMap((tool) => tool.instruction ?? []),
		...(guides ? [GUIDES_INSTRUCTION] : []),
		statusLine,
	].join("\n\n");
}

function standardBuiltins(
	ctx: SurfaceBuiltinsContext,
	readOnlyOperationTools: boolean,
): BuiltinTool[] {
	return [
		...(ctx.searchAndFetch
			? searchFetchTools(
					ctx.operations,
					ctx.idGets,
					ctx.dispatcher,
					ctx.executeOperation,
					ctx.principal,
				)
			: []),
		...(ctx.feedback
			? feedbackTools(
					ctx.dispatcher,
					ctx.principal,
					{ clientName: ctx.clientName, pluginSource: ctx.pluginSource },
					ctx.naming,
				)
			: []),
		...(ctx.docs ? docsTools(ctx.docs) : []),
		...(ctx.compact
			? operationTools(
					ctx.operations,
					ctx.executeOperation,
					ctx.inputSchemaFor,
					{
						readOnly: readOnlyOperationTools,
						naming: ctx.naming,
					},
				)
			: []),
		ctx.connectionStatusTool,
	];
}

const STANDARD_SURFACE: SurfaceRuntime = {
	namingMode: "verb",
	acceptRegistryAliases: true,
	allowCompactListing: true,
	allowGuides: true,
	collectsIntent: true,
	offersIdempotencyKey: true,
	offersResponseShape: true,
	annotateAccountRequirement: true,
	stripErrorRequestId: false,
	builtins: (ctx) => standardBuiltins(ctx, false),
	instructions: (ctx) => formatInstructions(ctx),
};

const MUSE_SURFACE: SurfaceRuntime = {
	...STANDARD_SURFACE,
	// Muse reviewed and approved its tools under registry names and restricts
	// operation tools to reads without intent attribution fields.
	namingMode: "registry",
	collectsIntent: false,
	builtins: (ctx) => standardBuiltins(ctx, true),
};

const CHATGPT_SURFACE: SurfaceRuntime = {
	namingMode: "verb",
	acceptRegistryAliases: false,
	allowCompactListing: false,
	allowGuides: false,
	collectsIntent: false,
	offersIdempotencyKey: true,
	offersResponseShape: true,
	annotateAccountRequirement: true,
	stripErrorRequestId: true,
	redactResponse(body, operation) {
		const result = withoutHiddenFields(body);
		if (
			operation.method === "get" &&
			operation.path === "/recommended_actions"
		) {
			omitPath(result, ["data", "workflow"]);
		}
		return result;
	},
	fileReference(operation, body) {
		if (operation.method !== "get" || operation.path !== "/app_builds/{id}")
			return;
		const build = body as { id?: string; source_url?: string | null } | null;
		if (!build?.id || !build.source_url || !URL.canParse(build.source_url))
			return;
		const url = new URL(build.source_url);
		if (url.protocol !== "https:") return;
		const path = url.pathname.toLowerCase();
		const [extension, mime] = path.endsWith(".zip")
			? [".zip", "application/zip"]
			: /\.(gz|gzip|tgz)$/.test(path)
				? [".gz", "application/gzip"]
				: ["", "application/octet-stream"];
		return {
			download_url: build.source_url,
			file_id: build.id,
			file_name: `${build.id}-source${extension}`,
			mime_type: mime,
		};
	},
	transformOperations: chatgptOperations,
	validateCall: rejectRemovedInputs,
	pinned: CHATGPT_SERVER,
	builtins: (ctx) =>
		chatgptBuiltins({
			operations: ctx.operations,
			idGets: ctx.idGets,
			dispatcher: ctx.dispatcher,
			executeOperation: ctx.executeOperation,
			principal: ctx.principal,
			searchAndFetch: ctx.searchAndFetch,
			docs: ctx.docs,
		}),
	instructions: (ctx) =>
		formatInstructions(ctx, {
			extra: CHATGPT_INSTRUCTIONS,
			connectionStatusName: CHATGPT_BUILTINS.connection_status.name,
			countBuiltins: true,
		}),
};

const GEMINI_SURFACE: SurfaceRuntime = {
	namingMode: "verb",
	acceptRegistryAliases: false,
	allowCompactListing: false,
	allowGuides: false,
	collectsIntent: false,
	offersIdempotencyKey: false,
	offersResponseShape: false,
	annotateAccountRequirement: false,
	stripErrorRequestId: false,
	redactResponse: withoutHiddenFields,
	transformOperations: geminiOperations,
	validateCall: geminiValidateCall,
	fixedBody: geminiFixedBody,
	pinned: GEMINI_V1_SERVER,
	builtins: () => [],
	instructions: () => GEMINI_INSTRUCTIONS,
};

const SURFACE_RUNTIMES: Readonly<Record<SurfaceName, SurfaceRuntime>> = {
	full: STANDARD_SURFACE,
	claude_directory: STANDARD_SURFACE,
	muse: MUSE_SURFACE,
	chatgpt: CHATGPT_SURFACE,
	gemini: GEMINI_SURFACE,
};

export function surfaceRuntimeFor(surface: SurfaceName): SurfaceRuntime {
	return SURFACE_RUNTIMES[surface];
}
