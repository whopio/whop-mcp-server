import type { OperationDef } from "../registry/types.ts";

export const VERBOSE_FIELD = "verbose";
export const FIELDS_FIELD = "fields";

export const RESPONSE_SHAPE_DESCRIPTION =
	"Operations that list or get payments, members, accounts, products and similar records trim them (no icons, addresses, IPs, empty fields). When the input schema from search_operations or describe_operation has verbose or fields, put verbose: true (every field) or fields: [...] (top-level picks) inside arguments.";

const MAX_NAMED_FIELDS = 12;

export const RESPONSE_SHAPE_PROPERTIES = {
	[VERBOSE_FIELD]: {
		type: "boolean",
		description: "Return every field, untrimmed.",
	},
	[FIELDS_FIELD]: {
		type: "array",
		items: { type: "string" },
		description: "Only these top-level fields (plus id).",
	},
} as const;

/** A response body plus the one-line notes that follow it in the tool result. */
export class ShapedResult {
	constructor(
		readonly body: unknown,
		readonly notes: string[],
	) {}
}

export function renderBlocks(value: unknown): string[] {
	const shaped = value instanceof ShapedResult;
	const blocks = [JSON.stringify(shaped ? value.body : value)];
	return shaped && value.notes.length
		? [...blocks, value.notes.join("\n")]
		: blocks;
}

export function renderResult(value: unknown): string {
	return renderBlocks(value).join("\n\n");
}

export interface ShapeOptions {
	verbose?: boolean;
	fields?: string[];
}

export function takeShapeOptions(
	operation: OperationDef,
	args: Record<string, unknown>,
): ShapeOptions {
	if (!operation.responseOmit) return {};
	const { [VERBOSE_FIELD]: verbose, [FIELDS_FIELD]: fields } = args;
	delete args[VERBOSE_FIELD];
	delete args[FIELDS_FIELD];
	return {
		verbose: verbose === true,
		fields: Array.isArray(fields)
			? fields.filter((field): field is string => typeof field === "string")
			: undefined,
	};
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmpty(value: unknown): boolean {
	return (
		value === null ||
		value === undefined ||
		(Array.isArray(value) && value.length === 0) ||
		(isObject(value) && Object.keys(value).length === 0)
	);
}

function dropEmpty(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(dropEmpty).filter((entry) => !isEmpty(entry));
	}
	if (!isObject(value)) return value;
	const out: Json = {};
	for (const [key, entry] of Object.entries(value)) {
		const kept = dropEmpty(entry);
		if (!isEmpty(kept)) out[key] = kept;
	}
	return out;
}

// Arrays are transparent: "line_items.sku" reaches every line item's sku.
// "*" matches any one key. Returns true when something was removed.
export function omitPath(value: unknown, path: string[]): boolean {
	if (Array.isArray(value)) {
		return value.map((entry) => omitPath(entry, path)).some(Boolean);
	}
	if (!isObject(value)) return false;
	const [head, ...rest] = path;
	const keys =
		head === "*" ? Object.keys(value) : head! in value ? [head!] : [];
	let removed = false;
	for (const key of keys) {
		if (rest.length === 0) {
			delete value[key];
			removed = true;
		} else if (omitPath(value[key], rest)) {
			removed = true;
		}
	}
	return removed;
}

function paginationNote(body: Json): string | undefined {
	const pageInfo = body.page_info;
	if (
		!isObject(pageInfo) ||
		pageInfo.has_next_page !== true ||
		typeof pageInfo.end_cursor !== "string"
	) {
		return undefined;
	}
	return `More results: call again with after: "${pageInfo.end_cursor}".`;
}

export function shapeResponse(
	operation: OperationDef,
	body: unknown,
	options: ShapeOptions,
): unknown {
	if (!isObject(body)) return body;
	const notes: string[] = [];
	const isList = Array.isArray(body.data);
	const more = isList ? paginationNote(body) : undefined;
	if (more) notes.push(more);

	const omit = operation.responseOmit;
	if (!omit || options.verbose) {
		return notes.length ? new ShapedResult(body, notes) : body;
	}

	const records = (isList ? (body.data as unknown[]) : [body]).filter(isObject);
	const removed = new Set<string>();
	const fields = options.fields?.length
		? new Set(["id", ...options.fields])
		: undefined;
	const shaped = structuredClone(records).map((record) => {
		if (fields) {
			for (const key of Object.keys(record)) {
				if (!fields.has(key)) {
					delete record[key];
					removed.add(key);
				}
			}
			return record;
		}
		for (const path of omit) {
			if (omitPath(record, path.split("."))) removed.add(path);
		}
		return record;
	});

	const tidy = (record: Json) => (fields ? record : dropEmpty(record));
	const trimmed = isList
		? { ...body, data: shaped.map(tidy) }
		: (tidy(shaped[0]) as Json);
	if (removed.size > 0) {
		const names = [...removed].slice(0, MAX_NAMED_FIELDS).join(", ");
		notes.unshift(
			`${removed.size} fields omitted (${names}${removed.size > MAX_NAMED_FIELDS ? ", ..." : ""}). Pass verbose: true for every field, or fields: [...] to pick.`,
		);
	}
	return new ShapedResult(trimmed, notes);
}
