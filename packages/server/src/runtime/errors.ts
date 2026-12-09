import { idPrefix, isIdField } from "../registry/ids.ts";
import type { JsonSchema, OperationDef } from "../registry/types.ts";

export type WhopMcpErrorCode =
	| "invalid_input"
	| "not_authenticated"
	| "missing_scope"
	| "account_mismatch"
	| "account_required"
	| "confirmation_invalid"
	| "not_found"
	| "conflict"
	| "rate_limited"
	| "upstream_unavailable"
	| "upstream_error"
	| "timeout"
	| "response_too_large"
	| "tool_not_found"
	| "internal_error";

export class WhopMcpError extends Error {
	readonly code: WhopMcpErrorCode;
	readonly status?: number;
	readonly requestId?: string;
	readonly details?: unknown;
	/** True when repeating the same call later may succeed. */
	readonly retryable: boolean;

	constructor(
		code: WhopMcpErrorCode,
		message: string,
		options: {
			status?: number;
			requestId?: string;
			details?: unknown;
			retryable?: boolean;
		} = {},
	) {
		super(message);
		this.name = "WhopMcpError";
		this.code = code;
		this.status = options.status;
		this.requestId = options.requestId;
		this.details = options.details;
		this.retryable = options.retryable ?? false;
	}

	toResult() {
		return {
			error: {
				code: this.code,
				message: this.message,
				retryable: this.retryable,
				...(this.status !== undefined ? { status: this.status } : {}),
				...(this.requestId ? { request_id: this.requestId } : {}),
				...(this.details !== undefined ? { details: this.details } : {}),
			},
		};
	}
}

const WRITE_OUTCOME_UNKNOWN =
	"The write may have completed; check with a read tool before retrying.";

const withNote = (message: string, note: string) =>
	/[.!?]$/.test(message.trimEnd())
		? `${message.trimEnd()} ${note}`
		: `${message.trimEnd()}. ${note}`;

export function ambiguousUpstreamError(
	code: "timeout" | "upstream_error" | "upstream_unavailable",
	message: string,
	readOnly: boolean,
	options?: { status?: number; requestId?: string; details?: unknown },
): WhopMcpError {
	return new WhopMcpError(
		code,
		readOnly ? message : withNote(message, WRITE_OUTCOME_UNKNOWN),
		{ ...options, retryable: readOnly },
	);
}

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
const KEY_PATTERN = /\b(?:apik|sk|whsec|rt|at)_[A-Za-z0-9]{8,}\b/g;

export function redactText(text: string): string {
	return text
		.replace(BEARER_PATTERN, "Bearer [redacted]")
		.replace(KEY_PATTERN, "[redacted]");
}

const SAFE_UPSTREAM_FIELDS = ["type", "code", "message", "param", "detail"];

/**
 * Normalizes an upstream API error body into a safe shape. Raw upstream
 * bodies are never forwarded — only a fixed set of fields survive, and each
 * surviving string is scrubbed of bearer tokens and key material.
 */
export function normalizeUpstreamError(
	status: number,
	body: unknown,
	requestId: string | undefined,
	options: { readOnly?: boolean; retryAfter?: string | null } = {},
): WhopMcpError {
	let message = `Whop API request failed with status ${status}`;
	let details: Record<string, unknown> | undefined;

	if (body !== null && typeof body === "object") {
		const error = (body as Record<string, unknown>).error;
		if (error !== null && typeof error === "object") {
			details = {};
			for (const field of SAFE_UPSTREAM_FIELDS) {
				const value = (error as Record<string, unknown>)[field];
				if (typeof value === "string") details[field] = redactText(value);
			}
			if (typeof details.message === "string") {
				message = details.message;
			}
		}
	}

	const code = upstreamErrorCode(status);

	if (code === "upstream_unavailable") {
		return ambiguousUpstreamError(code, message, options.readOnly ?? false, {
			status,
			requestId,
			details,
		});
	}

	const rawRetryAfter =
		code === "rate_limited" ? options.retryAfter?.trim() : undefined;
	const retryAfter = rawRetryAfter ? redactText(rawRetryAfter) : undefined;
	return new WhopMcpError(
		code,
		retryAfter
			? withNote(
					message,
					`Retry after ${/^\d+$/.test(retryAfter) ? `${retryAfter}s` : retryAfter}.`,
				)
			: message,
		{
			status,
			requestId,
			details: retryAfter ? { ...details, retry_after: retryAfter } : details,
			retryable: code === "rate_limited",
		},
	);
}

/** Maps an upstream HTTP status to a stable code agents can branch on. */
function upstreamErrorCode(status: number): WhopMcpErrorCode {
	if (status === 401) return "not_authenticated";
	if (status === 403) return "missing_scope";
	if (status === 400 || status === 422) return "invalid_input";
	if (status === 404) return "not_found";
	if (status === 409) return "conflict";
	if (status === 429) return "rate_limited";
	if (status >= 500) return "upstream_unavailable";
	return "upstream_error";
}

/** What a 404 hint can point at on this connection. */
export interface NotFoundHintContext {
	/** The operations this connection can call. */
	operations: readonly OperationDef[];
	/** The manifest's id prefix -> list tool map. */
	idLists: Readonly<Record<string, string>>;
	args?: Record<string, unknown>;
	/** The account input is injected from the bound account, so it never names the missing record. */
	accountBound?: boolean;
}

/**
 * Adds the tool that returns valid ids to a 404, so an agent knows where to
 * find the right id instead of repeating the call.
 *
 * A by-id operation names the list operation on its innermost collection,
 * e.g. /ad_campaigns/{id} -> GET /ad_campaigns and
 * /affiliates/{id}/overrides/{override_id} -> GET /affiliates/{id}/overrides.
 * When the id passed has the prefix of a different resource (a mem_ id sent
 * to products_get), the hint says which tool that id came from.
 *
 * Any other operation names the list tool for each prefixed id it was given
 * in an id input (id, *_id, *_ids).
 */
export function withNotFoundHint(
	error: WhopMcpError,
	operation: OperationDef,
	context: NotFoundHintContext,
): WhopMcpError {
	if (error.code !== "not_found") return error;
	// A nested call (POST /affiliates/{id}/overrides) can 404 on its path id
	// or on an id in its body, so both hints apply; the path id is covered
	// by the first.
	const byId = byIdHint(operation, context);
	const supplied = suppliedIdsHint(
		operation,
		context,
		byId ? recordParam(operation) : undefined,
	);
	const hint = [byId, supplied].filter(Boolean).join(" ");
	if (!hint) return error;
	return new WhopMcpError("not_found", withNote(error.message, hint), {
		status: error.status,
		requestId: error.requestId,
		details: error.details,
		retryable: error.retryable,
	});
}

function listForPrefix(
	prefix: string,
	{ operations, idLists }: NotFoundHintContext,
): OperationDef | undefined {
	if (!Object.hasOwn(idLists, prefix)) return undefined;
	return operations.find((op) => op.toolName === idLists[prefix]);
}

function byIdHint(
	operation: OperationDef,
	context: NotFoundHintContext,
): string | undefined {
	const list = collectionList(operation, context.operations);
	if (!list) return undefined;
	const hint = `Find valid ids with ${listCall(list)}.`;
	const param = recordParam(operation);
	const supplied = context.args?.[param];
	const prefix = typeof supplied === "string" ? idPrefix(supplied) : undefined;
	const source = prefix ? listForPrefix(prefix, context) : undefined;
	if (!source || source.toolName === list.toolName) return hint;
	return `${param} "${supplied}" is a ${prefix}_ id, which comes from ${source.toolName}, not ${list.toolName}. ${hint}`;
}

const MAX_ID_HINTS = 3;

function suppliedIdsHint(
	operation: OperationDef,
	context: NotFoundHintContext,
	skip: string | undefined,
): string | undefined {
	const hints = new Map<string, string>();
	const visit = (
		name: string,
		value: unknown,
		schema: JsonSchema | undefined,
	): void => {
		if (Array.isArray(value)) {
			for (const item of value) visit(name, item, schema?.items);
			return;
		}
		if (value && typeof value === "object") {
			for (const [key, child] of Object.entries(value)) {
				visit(key, child, schema?.properties?.[key]);
			}
			return;
		}
		if (typeof value !== "string" || !isIdField(name) || schema?.enum) return;
		const prefix = idPrefix(value);
		const list = prefix ? listForPrefix(prefix, context) : undefined;
		if (!prefix || !list || hints.has(prefix)) return;
		hints.set(prefix, `${prefix}_ ids with ${listCall(list)}`);
	};
	for (const [name, value] of Object.entries(context.args ?? {})) {
		if (name === skip) continue;
		if (context.accountBound && name === operation.accountParam) continue;
		visit(name, value, operation.inputSchema.properties?.[name]);
	}
	if (hints.size === 0) return undefined;
	return `Check the ids you passed. Find valid ${[...hints.values()].slice(0, MAX_ID_HINTS).join(", ")}.`;
}

/** The list operation on a by-id path's innermost collection. */
function collectionList(
	operation: OperationDef,
	operations: readonly OperationDef[],
): OperationDef | undefined {
	const index = operation.path.lastIndexOf("/{");
	if (index === -1) return undefined;
	const collection = operation.path.slice(0, index);
	return operations.find(
		(op) =>
			op.method === "get" &&
			op.verbName.startsWith("list_") &&
			op.path === collection,
	);
}

/** The path parameter that names the record, e.g. override_id. */
export function recordParam(operation: OperationDef): string {
	const start = operation.path.lastIndexOf("/{") + 2;
	return operation.path.slice(start, operation.path.indexOf("}", start));
}

function listCall(list: OperationDef): string {
	const needs = [
		...(list.requiresAccount && list.accountParam ? [list.accountParam] : []),
		...(list.inputSchema.required ?? []),
	];
	return `${list.toolName}${needs.length ? ` (needs ${needs.join(", ")})` : ""}`;
}
