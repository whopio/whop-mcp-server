import type { JsonSchema } from "../registry/types.ts";

/**
 * Minimal JSON Schema validator covering the subset the registry generator
 * emits (type, enum, properties, required, items, additionalProperties,
 * oneOf/anyOf, nullable). Hand-rolled because Ajv compiles validators with
 * `new Function`, which Cloudflare Workers disallow.
 */
export function validateAgainstSchema(
	value: unknown,
	schema: JsonSchema,
	path = "$",
): string[] {
	const errors: string[] = [];
	validate(value, schema, path, errors);
	return errors;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") {
		return Number.isInteger(value) ? "integer" : "number";
	}
	return typeof value;
}

function typeMatches(actual: string, expected: string): boolean {
	if (expected === "number") return actual === "number" || actual === "integer";
	return actual === expected;
}

function validate(
	value: unknown,
	schema: JsonSchema,
	path: string,
	errors: string[],
): void {
	if (value === null && schema.nullable) return;

	const union = schema.oneOf ?? schema.anyOf;
	if (union) {
		const attempts = union.map((variant) =>
			validateAgainstSchema(value, variant, path),
		);
		if (!attempts.some((attempt) => attempt.length === 0)) {
			// The caller most likely meant a variant of the same type as the
			// value, and among those the one with the fewest problems, so its
			// first problem is the useful one to show.
			const actual = typeOf(value);
			const sameType = attempts.filter((_, i) => {
				const type = union[i]?.type;
				if (type === undefined) return true;
				const types = Array.isArray(type) ? type : [type];
				return types.some((t) => typeMatches(actual, t));
			});
			const candidates = sameType.length ? sameType : attempts;
			const closest = candidates.length
				? candidates.reduce((best, attempt) =>
						attempt.length < best.length ? attempt : best,
					)
				: undefined;
			errors.push(
				`${path} does not match any allowed variant (${closest?.[0] ?? "no variants"})`,
			);
		}
		return;
	}

	if (schema.allOf) {
		for (const part of schema.allOf) validate(value, part, path, errors);
		return;
	}

	if (schema.type) {
		const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
		const actual = typeOf(value);
		if (!expected.some((t) => typeMatches(actual, t))) {
			const example = exampleOf(schema);
			errors.push(
				`${path} must be ${expected.join(" or ")}, got ${actual}${example ? ` (${example})` : ""}`,
			);
			return;
		}
	}

	if (schema.enum && !schema.enum.some((e) => e === value)) {
		errors.push(`${path} must be ${oneOf(schema.enum)}`);
		return;
	}

	if (Array.isArray(value) && schema.items) {
		value.forEach((item, i) =>
			validate(item, schema.items as JsonSchema, `${path}[${i}]`, errors),
		);
	}

	if (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(schema.properties ||
			schema.required ||
			schema.additionalProperties !== undefined)
	) {
		const obj = value as Record<string, unknown>;
		const properties = schema.properties ?? {};

		for (const name of schema.required ?? []) {
			if (obj[name] === undefined) {
				const expected = properties[name] && describe(properties[name]);
				errors.push(
					`${path}.${name} is required${expected ? ` (${expected})` : ""}`,
				);
			}
		}

		const declared = Object.keys(properties);
		let listedDeclared = false;
		for (const [name, propValue] of Object.entries(obj)) {
			if (propValue === undefined) continue;
			const propSchema = properties[name];
			if (propSchema) {
				validate(propValue, propSchema, `${path}.${name}`, errors);
			} else if (schema.additionalProperties === false) {
				const hint = undeclaredHint(name, declared, !listedDeclared);
				if (hint.startsWith(" (declared:")) listedDeclared = true;
				errors.push(`${path}.${name} is not a declared property${hint}`);
			} else if (
				schema.additionalProperties &&
				typeof schema.additionalProperties === "object"
			) {
				validate(
					propValue,
					schema.additionalProperties,
					`${path}.${name}`,
					errors,
				);
			}
		}
	}
}

const MAX_LISTED = 15;
const MAX_DECLARED_LISTED = 10;
const MAX_EXAMPLE_LENGTH = 80;

const FORMAT_EXAMPLES: Record<string, string> = {
	"date-time": "2026-01-31T12:00:00Z",
	date: "2026-01-31",
	email: "name@example.com",
	uri: "https://example.com",
	url: "https://example.com",
};

function oneOf(values: unknown[]): string {
	const listed = values.slice(0, MAX_LISTED).map((v) => JSON.stringify(v));
	const more = values.length - listed.length;
	return `one of [${listed.join(", ")}${more > 0 ? `, …${more} more` : ""}]`;
}

function exampleOf(schema: JsonSchema): string | undefined {
	if (schema.enum?.length) return oneOf(schema.enum);
	const example =
		schema.example !== undefined
			? schema.example
			: schema.items?.example !== undefined
				? [schema.items.example]
				: schema.items?.enum?.length
					? [schema.items.enum[0]]
					: undefined;
	if (example !== undefined) {
		const text = JSON.stringify(example);
		if (text.length <= MAX_EXAMPLE_LENGTH) return `e.g. ${text}`;
	}
	const format = schema.format ? FORMAT_EXAMPLES[schema.format] : undefined;
	if (format) return `e.g. ${JSON.stringify(format)}`;
	return undefined;
}

/** What a missing field takes: its type plus an example or allowed values. */
function describe(schema: JsonSchema): string | undefined {
	const types = (
		Array.isArray(schema.type) ? schema.type : [schema.type]
	).filter((t): t is string => typeof t === "string" && t !== "null");
	const example = exampleOf(schema);
	const parts = [types.join(" or "), example].filter(Boolean);
	return parts.length ? parts.join(", ") : undefined;
}

function normalized(name: string): string {
	return name.toLowerCase().replace(/[_-]/g, "");
}

function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				previous[j] + 1,
				current[j - 1] + 1,
				previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length];
}

function undeclaredHint(
	name: string,
	declared: string[],
	allowList: boolean,
): string {
	if (declared.length === 0) return "";
	const target = normalized(name);
	let best: { name: string; distance: number } | undefined;
	for (const candidate of declared) {
		const distance = editDistance(target, normalized(candidate));
		if (!best || distance < best.distance) best = { name: candidate, distance };
	}
	if (best && best.distance <= (target.length > 4 ? 2 : 1)) {
		return ` (did you mean "${best.name}"?)`;
	}
	if (!allowList || declared.length > MAX_DECLARED_LISTED) return "";
	return ` (declared: ${declared.join(", ")})`;
}
