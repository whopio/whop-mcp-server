import { PROFILE_NAMES, profilesForSafety } from "../policy/profiles.ts";
import type {
	AccountParam,
	ExclusionDef,
	HttpMethod,
	JsonSchema,
	OperationDef,
	OperationParameter,
	OperationSafety,
	OperationSurface,
	PendingReviewDef,
	PrincipalType,
	RegistryManifest,
	SafetyClassification,
} from "./types.ts";
import { idPrefix, isIdField } from "./ids.ts";

export const GENERATOR_VERSION = "2.6.0";

const HTTP_METHODS: HttpMethod[] = ["get", "post", "put", "patch", "delete"];

const ACCOUNT_PARAMS: readonly AccountParam[] = [
	"company_id",
	"account_id",
	"parent_company_id",
];

const STRIPPED_PARAMETERS = new Set(["authorization", "api-version-date"]);

/**
 * Kept identical to the public CLI's sync-spec.ts so the tool names this
 * registry produces stay identical to the CLI surface that is already public.
 * Do not change an entry here without a documented alias or migration window.
 * Entries whose path only exists in the native-filtered spec are harmless
 * lookups here; they exist for naming parity.
 */
const OP_ID_OVERRIDES: Record<string, string> = {
	"GET /claim_links/{id}": "get-claim-link",
	"GET /swaps": "status",
	"GET /partners/{id}": "retrieve",
	// Root-collection GET infers "list", which GET /partners/businesses claims in the Referrals tag.
	"GET /partners/businesses": "list",
	"GET /partners/businesses/{id}": "get",
	"GET /partners/businesses/{id}/earnings": "earnings",
	// PATCH and DELETE both infer "businesses" from the static path segment.
	"DELETE /partners/businesses/{id}": "delete",
	"GET /workforce/bounties": "list",
	"GET /workforce/bounties/{id}": "get",
	// Subgroup GET on /stats/{metric}/{format} infers "list", but these build a time series, a report or cohorts from the metrics named.
	"GET /stats/{metric}/time_series": "build",
	"GET /stats/{metric}/reports": "build",
	"GET /stats/{metric}/cohorts": "build",
	// Root-collection GET infers "list", which GET /financial-activity already claims in the Ledgers tag.
	"GET /financial_reports": "report",
	// Root-collection GET infers "list", which GET /cards already claims in the Cards tag.
	"GET /card_transactions": "transactions",
	"GET /card_transactions/{id}": "get-transaction",
	// Custom roles share the Team Members tag with /team_members, which already claims "list", "create", "get", "update" and "delete".
	"GET /authorized_roles": "roles",
	"POST /authorized_roles": "create-role",
	"GET /authorized_roles/{id}": "get-role",
	"PATCH /authorized_roles/{id}": "update-role",
	"DELETE /authorized_roles/{id}": "delete-role",
	// GET and PATCH both infer "preferences" from the static path segment.
	"GET /accounts/{account_id}/preferences": "preferences",
	"PATCH /accounts/{account_id}/preferences": "update-preferences",
	"GET /accounts/{account_id}/financing_providers": "financing-providers",
	// Docs-subgroup operations are named within their subgroup.
	// /users/me/preferences is a singleton, so its GET reads rather than lists.
	"GET /users/me/preferences": "get",
	"GET /accounts/{account_id}/fees": "get",
	"PATCH /accounts/{account_id}/fees": "update",
	"POST /users/me/passkeys": "register",
	"POST /users/me/oauth_grants": "authorize",
	"GET /payouts/supported_methods": "supported-methods",
	"GET /permissions": "check",
	// GET, POST and DELETE all infer "partners" from the static path segment.
	"GET /external_accounts/{external_account_id}/partners": "partners",
	"POST /external_accounts/{external_account_id}/partners": "add-partner",
	"DELETE /external_accounts/{external_account_id}/partners/{id}":
		"remove-partner",
	"GET /social_accounts/{id}/partners": "partners",
	"POST /social_accounts/{id}/partners": "add-partner",
	"DELETE /social_accounts/{id}/partners/{partner_id}": "remove-partner",
	// GET and PATCH both infer "me" from the static path segment.
	"GET /users/me": "me",
	"PATCH /users/me": "update-me",
	// Root-collection POST infers "create", which POST /ads already claims in the Ads tag.
	"POST /ad_stats": "report-stats",
	"POST /ad_issues": "report-issues",
	// The verb methods all infer "methods" from the static path segment.
	// GET and POST both infer "notes" from the static path segment.
	"GET /members/{member_id}/notes": "list",
	"POST /members/{member_id}/notes": "create",
	"GET /payouts/methods": "methods",
	"POST /payouts/methods": "create-method",
	"PATCH /payouts/methods/{id}": "update-method",
	"DELETE /payouts/methods/{id}": "delete-method",
	// Not part of the pre-existing CLI surface; named here to avoid collisions
	// between methods sharing a static path segment.
	"GET /affiliates/{id}/overrides": "list-overrides",
	"POST /affiliates/{id}/overrides": "create-override",
	"PATCH /affiliates/{id}/overrides/{override_id}": "update-override",
	"DELETE /affiliates/{id}/overrides/{override_id}": "delete-override",
	// Both infer "submissions": the {bounty_id} and {id} segments are filtered
	// out, leaving the same lone static segment.
	"GET /bounties/{bounty_id}/submissions": "submissions",
	"GET /bounties/{bounty_id}/submissions/{id}": "get-submission",
};

const SEND_PATH = "/wallets/send";
const SEND_TAG = "Sends";

export const SUBGROUP_KEY = "x-whop-docs-subgroup";

/** "Preferences/Notifications" → ["preferences", "notifications"], as the CLI nests it. */
export function subgroupCommandPath(subgroup: string): string[] {
	return subgroup
		.split("/")
		.map((segment) => segment.trim())
		.filter(Boolean)
		.map((segment) => segment.toLowerCase().replace(/\s+/g, "-"));
}

/** Names a subgroup operation from its subgroup's own collection onward (its last segment, or all of them joined with "_"), as the CLI does. */
function subgroupRelativeSegments(
	key: string,
	path: string,
	subgroup: string | undefined,
): string[] {
	const segments = path.split("/").filter(Boolean);
	if (!subgroup) return segments;

	const commandPath = subgroupCommandPath(subgroup).map((segment) =>
		segment.replace(/-/g, "_"),
	);
	const collections = [
		...new Set([commandPath.at(-1), commandPath.join("_")]),
	].filter((collection): collection is string => Boolean(collection));
	const start =
		collections
			.map((collection) => segments.indexOf(collection))
			.find((index) => index !== -1) ?? -1;
	if (start === -1) {
		fail(
			`${key} is in docs subgroup "${subgroup}", but its path has no ${collections.map((collection) => `"${collection}"`).join(" or ")} segment to name its tool from.`,
		);
	}
	return segments.slice(start);
}

export function inferOperationName(
	method: string,
	path: string,
	subgroup?: string,
): string {
	const key = `${method.toUpperCase()} ${path}`;
	if (OP_ID_OVERRIDES[key]) return OP_ID_OVERRIDES[key];

	const segments = subgroupRelativeSegments(key, path, subgroup);
	const actions = segments.slice(1).filter((s) => !s.startsWith("{"));
	if (actions.length > 0) return actions.join("-");

	const last = segments[segments.length - 1] ?? "";
	const isItem = last.startsWith("{");
	const m = method.toUpperCase();

	if (isItem) {
		if (m === "GET") return "get";
		if (m === "PATCH" || m === "PUT") return "update";
		if (m === "DELETE") return "delete";
	}
	if (m === "GET") return "list";
	if (m === "POST") return "create";
	if (m === "PATCH") return "update";
	if (m === "DELETE") return "delete";
	return method.toLowerCase();
}

export function groupNameForTag(tag: string): string {
	return tag.toLowerCase().replace(/\s+/g, "-");
}

const VERB_NAME_SYNONYMS: Record<string, string> = { retrieve: "get" };
const UNCOUNTED_NOUN =
	/(s|people|history|media|activity|feed|data|series|analytics|intelligence)$/;

function plural(word: string): string {
	if (UNCOUNTED_NOUN.test(word)) return word;
	return word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`;
}

/**
 * The verb-first tool name the hosted routes list (`list_payments`), read from
 * the OpenAPI operationId (`listPayments`). Lists are always plural, since
 * some operationIds name the collection in the singular (`listCourse`).
 * operation-overrides.yml's `verbName` replaces it where the operationId reads
 * badly or doesn't say what the operation does.
 */
export function inferVerbName(openapiOperationId: string): string {
	const [verb = "", ...rest] = openapiOperationId
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/-/g, "_")
		.toLowerCase()
		.split("_");
	const words = [VERB_NAME_SYNONYMS[verb] ?? verb, ...rest];
	const last = words.length - 1;
	if (words[0] === "list" && last > 0) words[last] = plural(words[last] ?? "");
	return words.join("_");
}

const TITLE_WORD_CASING: Readonly<Partial<Record<string, string>>> = {
	ai: "AI",
	api: "API",
	oauth: "OAuth",
	paypal: "PayPal",
	pdf: "PDF",
	url: "URL",
	whop: "Whop",
};

/**
 * Human-readable MCP tool title derived from a snake_case tool name
 * (e.g. `get_user_preferences` -> "Get user preferences"). Keeping titles
 * tied to verb names avoids bare OpenAPI subgroup summaries like "Retrieve"
 * or "Set" across every MCP surface.
 */
export function titleFromVerbName(verbName: string): string {
	const title = verbName
		.split("_")
		.map((word) => TITLE_WORD_CASING[word] ?? word)
		.join(" ");
	return title.charAt(0).toUpperCase() + title.slice(1);
}

export interface SafetyRule {
	name: string;
	match: {
		operations?: string[];
		tags?: string[];
		methods?: string[];
	};
	set: {
		classification?: SafetyClassification;
		financial?: boolean;
		credential?: boolean;
		externalPublication?: boolean;
		idempotency?: "none" | "supported" | "required";
		confirmation?: boolean;
	};
}

export interface OperationOverride {
	description?: string;
	summary?: string;
	principals?: PrincipalType[];
	requiresAccount?: boolean;
	listedSchemaOmit?: string[];
	listedSchemaOnly?: string[];
	verbName?: string;
}

export interface ScopeDefinition {
	user?: boolean;
	bot?: boolean;
	disallow_api_authorization?: boolean;
	disallow_app_authorization?: boolean;
	app_owned?: boolean;
	first_party?: boolean;
}

export interface GeneratorMetadata {
	safety: { rules: SafetyRule[] };
	exclusions: {
		exclusions: { operation: string; reason: string; owner: string }[];
	};
	overrides: {
		overrides: Record<string, OperationOverride>;
		core?: string[];
		responseOmit?: Record<string, string[]>;
	};
	/**
	 * The configured scope capabilities record which credential kinds can hold
	 * each scope. Principals are derived from them so tools a connection can
	 * never successfully call are not offered to it (e.g.
	 * developer:manage_api_key is user: false — a hosted OAuth grant gets a
	 * guaranteed 403).
	 */
	scopeDefinitions: Record<string, ScopeDefinition>;
}

/**
 * Mirrors the backend's PermissionActionMetadata predicates: allowed_on_user,
 * allowed_on_api_key (business), allowed_on_app. OpenAPI security is a list
 * of alternatives (OR), each requiring all of its scopes (AND) — a principal
 * is supported when it can hold every scope of at least one alternative. An
 * alternative with no scopes admits every principal.
 */
function principalsForSecurity(
	alternatives: string[][],
	definitions: Record<string, ScopeDefinition>,
	key: string,
): PrincipalType[] {
	const holdable = (scope: string, principal: PrincipalType): boolean => {
		const definition = definitions[scope];
		if (!definition) {
			fail(`No scope definition for scope "${scope}" on ${key}.`);
		}
		if (principal === "user") {
			return (
				definition.user === true &&
				definition.app_owned !== true &&
				definition.first_party !== true
			);
		}
		if (principal === "business") {
			return (
				definition.bot === true &&
				definition.disallow_api_authorization !== true &&
				definition.app_owned !== true
			);
		}
		return (
			definition.bot === true && definition.disallow_app_authorization !== true
		);
	};
	return (["user", "business", "app"] as const).filter((principal) =>
		alternatives.some((scopes) =>
			scopes.every((scope) => holdable(scope, principal)),
		),
	);
}

type OpenApiDocument = {
	info?: Record<string, unknown>;
	paths: Record<string, Record<string, unknown>>;
	components?: { schemas?: Record<string, unknown> };
};

class RegistryError extends Error {}

function fail(message: string): never {
	throw new RegistryError(message);
}

function dereference(
	node: unknown,
	doc: OpenApiDocument,
	seen: Set<string>,
): unknown {
	if (Array.isArray(node)) {
		return node.map((item) => dereference(item, doc, seen));
	}
	if (node === null || typeof node !== "object") return node;

	const obj = node as Record<string, unknown>;
	const ref = obj.$ref;
	if (typeof ref === "string") {
		if (seen.has(ref)) {
			return { description: `Recursive reference to ${ref}` };
		}
		const target = resolveRef(ref, doc);
		return dereference(target, doc, new Set([...seen, ref]));
	}

	const out: Record<string, unknown> = {};
	for (const key of Object.keys(obj)) {
		out[key] = dereference(obj[key], doc, seen);
	}
	return out;
}

function resolveRef(ref: string, doc: OpenApiDocument): unknown {
	if (!ref.startsWith("#/")) fail(`Unsupported external $ref: ${ref}`);
	let node: unknown = doc;
	for (const segment of ref.slice(2).split("/")) {
		if (node === null || typeof node !== "object") {
			fail(`Unresolvable $ref: ${ref}`);
		}
		node = (node as Record<string, unknown>)[
			segment.replace(/~1/g, "/").replace(/~0/g, "~")
		];
	}
	if (node === undefined) fail(`Unresolvable $ref: ${ref}`);
	return node;
}

function sortKeys<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map(sortKeys) as T;
	}
	if (value === null || typeof value !== "object") return value;
	const obj = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(obj).sort()) {
		out[key] = sortKeys(obj[key]);
	}
	return out as T;
}

interface RawOperation {
	method: HttpMethod;
	path: string;
	op: Record<string, unknown>;
	/** Path-item-level parameters, hoisted into every operation on the path. */
	pathItemParameters: unknown[];
	surface: OperationSurface;
}

// Served only on the vault host, where Basis Theory tokenizes the card details
// the operation carries before the request reaches Whop. The dispatcher sends
// every call to one base URL, so it cannot route these and must not offer them;
// they are listed as exclusions so the contract stays fully accounted for.
function isVaultOperation(op: Record<string, unknown>): boolean {
	return op["x-whop-vault"] === true;
}

const VAULT_EXCLUSION_REASON =
	"Served only on the vault host (x-whop-vault): the MCP dispatcher sends every call to one base URL and cannot route card details to Basis Theory. Use an official SDK, which routes the operation itself.";
const VAULT_EXCLUSION_OWNER = "vault-ingress";

const DEPRECATED_EXCLUSION_REASON =
	"Deprecated in the API contract in favor of a successor, so agents learn only the successor.";
const DEPRECATED_EXCLUSION_OWNER = "api-deprecation";

function collectOperations(doc: OpenApiDocument): RawOperation[] {
	const out: RawOperation[] = [];
	for (const path of Object.keys(doc.paths).sort()) {
		const item = doc.paths[path];
		const pathItemParameters = Array.isArray(item.parameters)
			? (item.parameters as unknown[])
			: [];
		for (const method of HTTP_METHODS) {
			const op = item[method];
			if (op && typeof op === "object") {
				const opRecord = op as Record<string, unknown>;
				const surface: OperationSurface =
					opRecord["x-whop-surface"] === "native" ||
					item["x-whop-surface"] === "native"
						? "native"
						: "legacy";
				out.push({ method, path, op: opRecord, pathItemParameters, surface });
			}
		}
	}
	return out;
}

function operationTag(
	op: Record<string, unknown>,
	path: string,
): string | null {
	if (path === SEND_PATH) return SEND_TAG;
	const tags = op.tags as string[] | undefined;
	return Array.isArray(tags) && tags.length > 0 ? tags[0] : null;
}

function operationKey(method: string, path: string): string {
	return `${method.toUpperCase()} ${path}`;
}

function matchesRule(
	rule: SafetyRule,
	key: string,
	tag: string,
	method: HttpMethod,
): boolean {
	const { operations, tags, methods } = rule.match;
	if (operations && !operations.includes(key)) return false;
	if (tags && !tags.includes(tag)) return false;
	if (methods && !methods.includes(method)) return false;
	return Boolean(operations || tags || methods);
}

/**
 * Returns null for a non-GET operation no rule matches. The caller drops the
 * operation into meta.pendingReview instead of the registry: an unclassified
 * write is never exposed as a tool.
 */
function classifySafety(
	key: string,
	tag: string,
	method: HttpMethod,
	rules: SafetyRule[],
): OperationSafety | null {
	if (method === "get") {
		return {
			classification: "read_only",
			financial: false,
			credential: false,
			externalPublication: false,
			idempotency: "none",
			confirmationRequired: false,
		};
	}

	for (const rule of rules) {
		if (!matchesRule(rule, key, tag, method)) continue;
		return {
			classification: rule.set.classification ?? "mutating",
			financial: rule.set.financial ?? false,
			credential: rule.set.credential ?? false,
			externalPublication: rule.set.externalPublication ?? false,
			idempotency: rule.set.idempotency ?? "none",
			confirmationRequired: rule.set.confirmation ?? false,
		};
	}

	return null;
}

interface BodyShape {
	present: boolean;
	/** Properties required by the body root and by EVERY variant of a union body. */
	required: string[];
	properties: Record<string, JsonSchema>;
	schema: JsonSchema | null;
}

function extractBody(
	op: Record<string, unknown>,
	doc: OpenApiDocument,
	key: string,
): BodyShape {
	const requestBody = op.requestBody as
		| { content?: Record<string, { schema?: unknown }> }
		| undefined;
	const jsonSchema = requestBody?.content?.["application/json"]?.schema;
	if (!jsonSchema) {
		return { present: false, required: [], properties: {}, schema: null };
	}

	const schema = flattenAllOf(
		dereference(jsonSchema, doc, new Set()) as JsonSchema,
		key,
	);
	const variants = schema.oneOf ?? schema.anyOf ?? [];
	if (!Array.isArray(variants)) {
		fail(`Unsupported request body shape for ${key}`);
	}

	const properties: Record<string, JsonSchema> = {};
	for (const shape of [schema, ...variants]) {
		if (shape.type && shape.type !== "object") {
			fail(`Non-object request body for ${key}`);
		}
		for (const [name, propSchema] of Object.entries(shape.properties ?? {})) {
			properties[name] ??= propSchema;
		}
	}

	const requiredInAllVariants = (variants[0]?.required ?? []).filter((name) =>
		variants.every((variant) => (variant.required ?? []).includes(name)),
	);

	return {
		present: true,
		required: [
			...new Set([...(schema.required ?? []), ...requiredInAllVariants]),
		],
		properties,
		schema,
	};
}

/**
 * A request body that extends a shared component (`allOf: [{ $ref }, { properties }]`, the shape
 * the backend emits for a body built on Api::V1::PaymentInput) is one object to a tool: its
 * properties and required names are the union of the parts. Dereferencing already inlined the
 * refs, so the parts are plain object schemas here. The first part to declare a property wins,
 * mirroring how the variant properties below are collected.
 */
function flattenAllOf(schema: JsonSchema, key: string): JsonSchema {
	if (!Array.isArray(schema.allOf)) return schema;

	const { allOf, ...rest } = schema;
	const merged: JsonSchema = {
		...rest,
		properties: { ...(schema.properties ?? {}) },
		required: [...(schema.required ?? [])],
	};
	for (const part of allOf.map((part) => flattenAllOf(part, key))) {
		if (part.type && part.type !== "object") {
			fail(`Non-object allOf member in the request body for ${key}`);
		}
		for (const [name, propSchema] of Object.entries(part.properties ?? {})) {
			merged.properties![name] ??= propSchema;
		}
		for (const name of part.required ?? []) {
			if (!merged.required!.includes(name)) merged.required!.push(name);
		}
		merged.type ??= part.type;
		merged.description ??= part.description;
	}
	return merged;
}

function buildOperation(
	raw: RawOperation,
	doc: OpenApiDocument,
	metadata: GeneratorMetadata,
	safety: OperationSafety,
): OperationDef {
	const { method, path } = raw;
	const key = operationKey(method, path);
	const op = raw.op;

	const openapiOperationId = op.operationId;
	if (typeof openapiOperationId !== "string" || !openapiOperationId) {
		fail(`Missing operationId for ${key}`);
	}

	const tag = operationTag(op, path);
	if (!tag) fail(`Missing tag for ${key}`);

	const group = groupNameForTag(tag);
	const subgroup = op[SUBGROUP_KEY] as string | undefined;
	// Matches the CLI's own MCP mode, which joins each nested command group with "_".
	const toolName = [
		group,
		...(subgroup ? subgroupCommandPath(subgroup) : []),
		inferOperationName(method, path, subgroup),
	].join("_");

	const rawParams = [
		...raw.pathItemParameters,
		...((op.parameters ?? []) as unknown[]),
	];
	const parameters: OperationParameter[] = [];
	for (const rawParam of rawParams) {
		const param = dereference(rawParam, doc, new Set()) as {
			name?: string;
			in?: string;
			required?: boolean;
			schema?: JsonSchema;
			description?: string;
		};
		if (!param.name || !param.in) fail(`Malformed parameter on ${key}`);
		if (STRIPPED_PARAMETERS.has(param.name.toLowerCase())) continue;
		if (param.in === "header") continue;
		if (param.in !== "path" && param.in !== "query") {
			fail(`Unsupported parameter location "${param.in}" on ${key}`);
		}
		parameters.push({
			name: param.name,
			in: param.in,
			required: Boolean(param.required),
			schema: param.schema ?? { type: "string" },
			description: param.description,
		});
	}

	const body = extractBody(op, doc, key);

	const accountParam =
		ACCOUNT_PARAMS.find(
			(name) =>
				parameters.some((p) => p.name === name) || name in body.properties,
		) ?? null;

	// x-whop-requires-account comes from the controller's requires_account
	// declaration: account_id is optional for account keys but not user tokens.
	const accountParamRequired = accountParam
		? parameters.some((p) => p.name === accountParam && p.required) ||
			body.required.includes(accountParam) ||
			op["x-whop-requires-account"] === true
		: false;
	const accountAlternatives = Array.isArray(op["x-whop-account-alternatives"])
		? (op["x-whop-account-alternatives"] as string[])
		: [];

	const override = metadata.overrides.overrides[key];

	const properties: Record<string, JsonSchema> = {};
	const required = new Set<string>();
	for (const param of parameters) {
		properties[param.name] = {
			...param.schema,
			...(param.description ? { description: param.description } : {}),
		};
		if (param.required) required.add(param.name);
	}
	for (const [name, schema] of Object.entries(body.properties)) {
		properties[name] ??= schema;
	}
	for (const name of body.required) required.add(name);
	// The dispatcher injects the bound account, so the model never has to
	// (and never gets to) choose one.
	if (accountParam) required.delete(accountParam);

	const inputSchema: JsonSchema = {
		type: "object",
		properties: sortKeys(properties),
		required: [...required].sort(),
		additionalProperties: false,
	};

	const security = op.security as { bearerAuth?: string[] }[] | undefined;
	// Missing or empty security means the endpoint takes no scopes at all.
	const alternatives =
		security && security.length > 0
			? security.map((alternative) => [...(alternative.bearerAuth ?? [])])
			: [[]];
	const scopeAlternatives = alternatives.map((alternative) =>
		[...new Set(alternative)].sort(),
	);
	// The flat union is kept for scope requesting (profile-scopes.ts) and display.
	const scopes = [...new Set(alternatives.flat())].sort();

	const scopePrincipals = principalsForSecurity(
		alternatives,
		metadata.scopeDefinitions,
		key,
	);
	// An override may narrow the scope-derived set but never widen it — the
	// backend would 403 the widened principal anyway.
	const principals = (override?.principals ?? scopePrincipals).filter((p) =>
		scopePrincipals.includes(p),
	);

	const description =
		override?.description ??
		(typeof op.description === "string" ? op.description : undefined);
	const verbName = override?.verbName ?? inferVerbName(openapiOperationId);

	return sortKeys({
		toolName,
		verbName,
		openapiOperationId,
		method,
		path,
		tag,
		group,
		surface: raw.surface,
		summary:
			override?.summary ??
			(typeof op.summary === "string" ? op.summary : undefined),
		description,
		parameters,
		hasRequestBody: body.present,
		bodyRequired: [...body.required].sort(),
		bodyProperties: Object.keys(body.properties).sort(),
		...(body.schema ? { bodySchema: body.schema } : {}),
		inputSchema,
		accountParam,
		requiresAccount: override?.requiresAccount ?? accountParamRequired,
		...(accountAlternatives.length
			? { accountAlternatives: [...accountAlternatives].sort() }
			: {}),
		...(override?.listedSchemaOmit?.length
			? { listedSchemaOmit: [...override.listedSchemaOmit].sort() }
			: {}),
		...(override?.listedSchemaOnly?.length
			? { listedSchemaOnly: [...override.listedSchemaOnly].sort() }
			: {}),
		...(metadata.overrides.responseOmit?.[key]?.length
			? { responseOmit: [...metadata.overrides.responseOmit[key]] }
			: {}),
		...(metadata.overrides.core?.includes(key)
			? { core: metadata.overrides.core.indexOf(key) + 1 }
			: {}),
		principals,
		scopeAlternatives,
		scopes,
		safety,
		annotations: {
			title: titleFromVerbName(verbName),
			readOnlyHint: safety.classification === "read_only",
			// Hosts key their don't-auto-approve behavior on destructiveHint, so
			// every confirmation-gated operation (money movement, credentials,
			// consequential actions) must carry it — not just deletes. Without
			// it a host may auto-approve a withdrawal.
			destructiveHint:
				safety.classification === "destructive" ||
				safety.confirmationRequired ||
				safety.financial ||
				safety.credential,
			idempotentHint:
				safety.classification === "read_only" ||
				safety.idempotency === "required" ||
				method === "delete" ||
				method === "put",
			openWorldHint: safety.externalPublication,
		},
		profiles: profilesForSafety(safety),
	}) as OperationDef;
}

export function buildRegistry(
	doc: OpenApiDocument,
	metadata: GeneratorMetadata,
	inputs: { openapiSha256: string },
): RegistryManifest {
	const apiVersionDate = doc.info?.["x-api-version-date"];
	if (typeof apiVersionDate !== "string" || !apiVersionDate) {
		fail(
			"OpenAPI contract is missing info.x-api-version-date — the registry cannot pin an API version.",
		);
	}

	const rawOperations = collectOperations(doc);
	const allKeys = new Set(
		rawOperations.map((raw) => operationKey(raw.method, raw.path)),
	);

	for (const entry of metadata.exclusions.exclusions) {
		if (!allKeys.has(entry.operation)) {
			fail(
				`exclusions.yml entry "${entry.operation}" matches no operation in the OpenAPI contract.`,
			);
		}
		if (!entry.reason || !entry.owner) {
			fail(`exclusions.yml entry "${entry.operation}" needs reason and owner.`);
		}
	}
	for (const key of Object.keys(metadata.overrides.overrides)) {
		if (!allKeys.has(key)) {
			fail(
				`operation-overrides.yml entry "${key}" matches no operation in the OpenAPI contract.`,
			);
		}
	}
	for (const key of Object.keys(metadata.overrides.responseOmit ?? {})) {
		if (!allKeys.has(key)) {
			fail(
				`operation-overrides.yml responseOmit entry "${key}" matches no operation in the OpenAPI contract.`,
			);
		}
	}
	for (const key of metadata.overrides.core ?? []) {
		if (!allKeys.has(key)) {
			fail(
				`operation-overrides.yml core entry "${key}" matches no operation in the OpenAPI contract.`,
			);
		}
	}
	for (const rule of metadata.safety.rules) {
		for (const key of rule.match.operations ?? []) {
			if (!allKeys.has(key)) {
				fail(
					`safety.yml rule "${rule.name}" references unknown operation "${key}".`,
				);
			}
		}
	}

	const excluded = new Map(
		metadata.exclusions.exclusions.map((entry) => [entry.operation, entry]),
	);

	const operations: OperationDef[] = [];
	const exclusions: ExclusionDef[] = [];
	const pendingReview: PendingReviewDef[] = [];
	const seenToolNames = new Map<string, string>();

	for (const raw of rawOperations) {
		const key = operationKey(raw.method, raw.path);
		const opId = raw.op.operationId;
		if (isVaultOperation(raw.op)) {
			exclusions.push({
				operation: key,
				openapiOperationId: typeof opId === "string" ? opId : "",
				reason: VAULT_EXCLUSION_REASON,
				owner: VAULT_EXCLUSION_OWNER,
			});
			continue;
		}

		const successor = raw.op["x-whop-successor"];
		if (raw.op.deprecated === true && typeof successor === "string") {
			exclusions.push({
				operation: key,
				openapiOperationId: typeof opId === "string" ? opId : "",
				reason: `${DEPRECATED_EXCLUSION_REASON} Use ${successor}.`,
				owner: DEPRECATED_EXCLUSION_OWNER,
			});
			continue;
		}

		const exclusion = excluded.get(key);
		if (exclusion) {
			exclusions.push({
				operation: key,
				openapiOperationId: typeof opId === "string" ? opId : "",
				reason: exclusion.reason,
				owner: exclusion.owner,
			});
			continue;
		}

		const tag = operationTag(raw.op, raw.path);
		if (!tag) fail(`Missing tag for ${key}`);

		const safety = classifySafety(key, tag, raw.method, metadata.safety.rules);
		if (!safety) {
			pendingReview.push({
				operation: key,
				openapiOperationId: typeof opId === "string" ? opId : "",
				tag,
				surface: raw.surface,
			});
			continue;
		}

		const operation = buildOperation(raw, doc, metadata, safety);
		if (operation.principals.length === 0) {
			// e.g. developer:manage_api_key is user: false with both API-key
			// authorizations disallowed — only interactive dashboard sessions
			// qualify, which no MCP connection is.
			exclusions.push({
				operation: key,
				openapiOperationId: typeof opId === "string" ? opId : "",
				reason: `No MCP principal can hold the required scope(s) ${operation.scopes.join(", ")} per the configured scope definitions.`,
				owner: "registry-generator",
			});
			continue;
		}
		const previous = seenToolNames.get(operation.toolName);
		if (previous) {
			fail(
				`Duplicate tool name "${operation.toolName}" from ${previous} and ${key}. Add an OP_ID_OVERRIDES entry or exclude the legacy duplicate.`,
			);
		}
		seenToolNames.set(operation.toolName, key);
		operations.push(operation);
	}

	// Routes that list verb names still answer to the registry names, so the two
	// share one namespace.
	const nameOwners = new Map(
		operations.map((op) => [op.toolName, operationKey(op.method, op.path)]),
	);
	for (const operation of operations) {
		const key = operationKey(operation.method, operation.path);
		const owner = nameOwners.get(operation.verbName);
		if (owner && owner !== key) {
			fail(
				`Tool name "${operation.verbName}" from ${key} is already used by ${owner}. Set a verbName for one of them in operation-overrides.yml.`,
			);
		}
		nameOwners.set(operation.verbName, key);
	}

	const exposedKeys = new Set(
		operations.map((op) => operationKey(op.method, op.path)),
	);
	for (const key of metadata.overrides.core ?? []) {
		if (!exposedKeys.has(key)) {
			fail(
				`operation-overrides.yml entry "${key}" in core is excluded or pending review, so it cannot be listed.`,
			);
		}
	}
	for (const operation of operations) {
		const properties = operation.inputSchema.properties ?? {};
		const key = operationKey(operation.method, operation.path);
		if (operation.listedSchemaOmit && operation.listedSchemaOnly) {
			fail(
				`operation-overrides.yml ${key} sets both listedSchemaOmit and listedSchemaOnly; use one.`,
			);
		}
		for (const name of operation.listedSchemaOnly ?? []) {
			if (!(name in properties)) {
				fail(
					`operation-overrides.yml listedSchemaOnly "${name}" is not an input of ${key}.`,
				);
			}
		}
		for (const name of operation.listedSchemaOmit ?? []) {
			if (!(name in properties)) {
				fail(
					`operation-overrides.yml listedSchemaOmit "${name}" is not an input of ${operationKey(operation.method, operation.path)}.`,
				);
			}
			if (operation.inputSchema.required?.includes(name)) {
				fail(
					`operation-overrides.yml listedSchemaOmit "${name}" is required by ${operationKey(operation.method, operation.path)}, so it must stay in the listed schema.`,
				);
			}
		}
	}

	// Code-point comparison, not localeCompare: ICU collation varies with the
	// host locale (macOS vs CI runners disagree on "-"), and the manifest
	// should be byte-identical for a given spec regardless of build host.
	operations.sort((a, b) =>
		a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0,
	);
	exclusions.sort((a, b) =>
		a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0,
	);
	pendingReview.sort((a, b) =>
		a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0,
	);

	const idLists = buildIdLists(operations);
	return {
		meta: {
			generatorVersion: GENERATOR_VERSION,
			openapiSha256: inputs.openapiSha256,
			apiVersionDate,
			operationCount: operations.length,
			nativeOperationCount: operations.filter((o) => o.surface === "native")
				.length,
			exclusionCount: exclusions.length,
			profiles: [...PROFILE_NAMES],
			pendingReview,
		},
		operations,
		exclusions,
		idLists,
		idGets: buildIdGets(operations, idLists),
	};
}

const DESCRIBED_PREFIX = /(?:^|[\s`(])([a-z][a-z0-9]{1,9})_(?=[`\s.,)]|$)/g;

function examplePrefix(
	name: string,
	schema: JsonSchema | undefined,
): string | undefined {
	const example = name.endsWith("_ids")
		? schema?.items?.example
		: schema?.example;
	return typeof example === "string" ? idPrefix(example) : undefined;
}

function isListOperation(op: OperationDef): boolean {
	return (
		op.method === "get" &&
		op.verbName.startsWith("list_") &&
		!op.path.endsWith("}")
	);
}

/**
 * Maps an id prefix (prod, mem, pay) to the tool that lists ids of that kind,
 * so a 404 can name where valid ids come from:
 *
 * 1. Id inputs (product_id: "prod_xxx") point at GET /<nouns>. A prefix used
 *    under several names takes the most common one that has a list.
 * 2. Prefixes still unmapped come from by-id GETs whose id parameter names
 *    prefixes in its example or description ("`prod_` or `pass_`"), pointing
 *    at that resource's list. A list named after the prefix wins, so `pay_`
 *    points at GET /payments though GET /invoices/{id} takes one too. Then
 *    native operations win over legacy.
 *
 * A list that requires the ids it returns (GET /files takes file_ids) is
 * never named, since an agent cannot call it without them.
 */
function buildIdLists(
	operations: readonly OperationDef[],
): Record<string, string> {
	const lists = new Map(
		operations.filter(isListOperation).map((op) => [op.path, op]),
	);
	const listsOwnIds = (list: OperationDef, prefix: string): boolean => {
		const nouns = pluralForms(list.path.slice(list.path.lastIndexOf("/") + 1));
		return (list.inputSchema.required ?? []).some((name) => {
			if (!isIdField(name)) return false;
			const noun = /^(.+)_ids?$/.exec(name)?.[1];
			return (
				(noun !== undefined && nouns.has(noun)) ||
				examplePrefix(name, list.inputSchema.properties?.[name]) === prefix
			);
		});
	};

	const nouns = new Map<string, Map<string, number>>();
	const walk = (properties: JsonSchema["properties"]) => {
		for (const [name, schema] of Object.entries(properties ?? {})) {
			const noun = /^(.+)_ids?$/.exec(name)?.[1];
			const prefix = noun ? examplePrefix(name, schema) : undefined;
			if (noun && prefix) {
				const counts = nouns.get(prefix) ?? new Map<string, number>();
				counts.set(noun, (counts.get(noun) ?? 0) + 1);
				nouns.set(prefix, counts);
			}
			walk(schema.properties);
			walk(schema.items?.properties);
		}
	};
	for (const op of operations) walk(op.inputSchema.properties);

	const index = new Map<string, OperationDef>();
	for (const [prefix, counts] of nouns) {
		const ranked = [...counts].sort((a, b) => b[1] - a[1]);
		for (const [noun] of ranked) {
			const list = [`/${noun}s`, `/${noun}es`, `/${noun.replace(/y$/, "ies")}`]
				.map((path) => lists.get(path))
				.find((op) => op && !listsOwnIds(op, prefix));
			if (list) {
				index.set(prefix, list);
				break;
			}
		}
	}

	const byId = [...operations].sort(
		(a, b) => Number(b.surface === "native") - Number(a.surface === "native"),
	);
	const candidates = byId.flatMap((op) => {
		if (op.method !== "get" || !op.path.endsWith("}")) return [];
		const cut = op.path.lastIndexOf("/{");
		const list = lists.get(op.path.slice(0, cut));
		if (!list) return [];
		const param = op.path.slice(cut + 2, -1);
		const schema = op.inputSchema.properties?.[param];
		if (!schema) return [];
		const prefixes = [
			examplePrefix(param, schema),
			...[...(schema.description ?? "").matchAll(DESCRIBED_PREFIX)].map(
				(match) => match[1],
			),
		];
		return prefixes.flatMap((prefix) =>
			prefix && !listsOwnIds(list, prefix) ? [{ prefix, list }] : [],
		);
	});
	const named = ({ prefix, list }: { prefix: string; list: OperationDef }) =>
		list.path.slice(list.path.lastIndexOf("/") + 1).startsWith(prefix);
	for (const { prefix, list } of [
		...candidates.filter(named),
		...candidates.filter((candidate) => !named(candidate)),
	]) {
		if (!index.has(prefix)) index.set(prefix, list);
	}

	return Object.fromEntries(
		[...index]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([prefix, list]) => [prefix, list.toolName]),
	);
}

/**
 * Maps an id prefix to the GET that loads one record from that id alone
 * (dspt -> disputes_get): the by-id GET beside the list idLists names. A
 * prefix whose GET also needs a parent id, or that has no by-id GET, is left
 * out.
 */
function buildIdGets(
	operations: readonly OperationDef[],
	idLists: Readonly<Record<string, string>>,
): Record<string, string> {
	const byTool = new Map(operations.map((op) => [op.toolName, op]));
	return Object.fromEntries(
		Object.entries(idLists).flatMap(([prefix, listTool]) => {
			const list = byTool.get(listTool);
			const get =
				list &&
				operations.find((op) => {
					const param = /^\/\{([^/{}]+)\}$/.exec(
						op.path.slice(list.path.length),
					)?.[1];
					const required = op.inputSchema.required ?? [];
					return (
						op.method === "get" &&
						op.path.startsWith(list.path) &&
						param !== undefined &&
						required.length === 1 &&
						required[0] === param
					);
				});
			return get ? [[prefix, get.toolName]] : [];
		}),
	);
}

function pluralForms(collection: string): Set<string> {
	return new Set([
		collection.replace(/ies$/, "y"),
		collection.replace(/es$/, ""),
		collection.replace(/s$/, ""),
	]);
}
