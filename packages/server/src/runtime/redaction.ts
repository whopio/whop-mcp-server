import {
	HIDDEN_NESTED_OUTPUTS,
	HIDDEN_OUTPUTS,
	RESTRICTED_FIELDS,
} from "../policy/redaction.ts";
import type { JsonSchema } from "../registry/types.ts";

export function withoutRestrictedProperties(schema: JsonSchema): JsonSchema {
	const stripped: JsonSchema = { ...schema };
	if (schema.properties) {
		stripped.properties = Object.fromEntries(
			Object.entries(schema.properties)
				.filter(([name]) => !RESTRICTED_FIELDS.has(name))
				.map(([name, property]) => [
					name,
					withoutRestrictedProperties(property),
				]),
		);
	}
	if (schema.required) {
		stripped.required = schema.required.filter(
			(name) => !RESTRICTED_FIELDS.has(name),
		);
	}
	if (schema.items) stripped.items = withoutRestrictedProperties(schema.items);
	if (
		typeof schema.additionalProperties === "object" &&
		schema.additionalProperties !== null
	) {
		stripped.additionalProperties = withoutRestrictedProperties(
			schema.additionalProperties,
		);
	}
	for (const union of ["oneOf", "anyOf", "allOf"] as const) {
		const variants = schema[union];
		if (variants) stripped[union] = variants.map(withoutRestrictedProperties);
	}
	return stripped;
}

export function restrictedFieldsIn(
	value: unknown,
	found: Set<string> = new Set(),
): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) restrictedFieldsIn(item, found);
	} else if (value !== null && typeof value === "object") {
		for (const [key, entry] of Object.entries(value)) {
			if (RESTRICTED_FIELDS.has(key)) found.add(key);
			else restrictedFieldsIn(entry, found);
		}
	}
	return found;
}

function hiddenInResults(key: string, parent: string | undefined): boolean {
	return (
		RESTRICTED_FIELDS.has(key) ||
		HIDDEN_OUTPUTS.has(key) ||
		(parent !== undefined && HIDDEN_NESTED_OUTPUTS.has(`${parent}.${key}`))
	);
}

function withoutHidden(value: unknown, parent: string | undefined): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => withoutHidden(item, parent));
	}
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !hiddenInResults(key, parent))
			.map(([key, entry]) => [key, withoutHidden(entry, key)]),
	);
}

export function withoutHiddenFields(body: unknown): unknown {
	return withoutHidden(body, undefined);
}
