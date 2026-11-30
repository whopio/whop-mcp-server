import { describe, expect, it } from "vitest";
import { validateAgainstSchema } from "../src/runtime/validate.ts";

describe("validateAgainstSchema", () => {
	it("checks primitive types", () => {
		expect(validateAgainstSchema("x", { type: "string" })).toEqual([]);
		expect(validateAgainstSchema(1, { type: "string" })).toHaveLength(1);
		expect(validateAgainstSchema(1, { type: "integer" })).toEqual([]);
		expect(validateAgainstSchema(1.5, { type: "integer" })).toHaveLength(1);
		expect(validateAgainstSchema(1.5, { type: "number" })).toEqual([]);
		expect(
			validateAgainstSchema(null, { type: "string", nullable: true }),
		).toEqual([]);
	});

	it("checks required and undeclared properties", () => {
		const schema = {
			type: "object",
			properties: { a: { type: "string" } },
			required: ["a"],
			additionalProperties: false,
		};
		expect(validateAgainstSchema({ a: "x" }, schema)).toEqual([]);
		expect(validateAgainstSchema({}, schema)).toHaveLength(1);
		expect(validateAgainstSchema({ a: "x", b: 1 }, schema)).toHaveLength(1);
	});

	it("checks enums, arrays, and unions", () => {
		expect(
			validateAgainstSchema("no", { enum: ["yes", "maybe"] }),
		).toHaveLength(1);
		expect(
			validateAgainstSchema(["a", 1], {
				type: "array",
				items: { type: "string" },
			}),
		).toHaveLength(1);
		const union: import("../src/registry/types.ts").JsonSchema = {
			oneOf: [
				{
					type: "object",
					properties: { a: { type: "string" } },
					required: ["a"],
				},
				{
					type: "object",
					properties: { b: { type: "integer" } },
					required: ["b"],
				},
			],
		};
		expect(validateAgainstSchema({ a: "x" }, union)).toEqual([]);
		expect(validateAgainstSchema({ b: 2 }, union)).toEqual([]);
		expect(validateAgainstSchema({ c: true }, union)).toHaveLength(1);
	});
});

describe("validation messages tell the caller what to send", () => {
	const schema: import("../src/registry/types.ts").JsonSchema = {
		type: "object",
		properties: {
			title: { type: "string", example: "Interior Deep Clean" },
			visibility: { type: "string", enum: ["visible", "hidden", "archived"] },
			price: { type: ["number", "null"], example: 10 },
			starts_at: { type: "string", format: "date-time" },
			labels: { type: "array", items: { type: "string", example: "interior" } },
			company_id: { type: "string", example: "biz_xxxxxxxxxxxxxx" },
		},
		required: ["title", "visibility"],
		additionalProperties: false,
	};

	it("shows the allowed values or an example for a missing field", () => {
		expect(validateAgainstSchema({}, schema)).toEqual([
			'$.title is required (string, e.g. "Interior Deep Clean")',
			'$.visibility is required (string, one of ["visible", "hidden", "archived"])',
		]);
	});

	it("shows an example when the type is wrong", () => {
		const base = { title: "x", visibility: "visible" };
		expect(validateAgainstSchema({ ...base, price: "ten" }, schema)).toEqual([
			"$.price must be number or null, got string (e.g. 10)",
		]);
		expect(validateAgainstSchema({ ...base, starts_at: 5 }, schema)).toEqual([
			'$.starts_at must be string, got integer (e.g. "2026-01-31T12:00:00Z")',
		]);
		expect(validateAgainstSchema({ ...base, labels: "a" }, schema)).toEqual([
			'$.labels must be array, got string (e.g. ["interior"])',
		]);
		expect(
			validateAgainstSchema("active", {
				type: "array",
				items: { type: "string", enum: ["active", "canceled"] },
			}),
		).toEqual(['$ must be array, got string (e.g. ["active"])']);
	});

	it("lists enum values, capped for long enums", () => {
		expect(
			validateAgainstSchema({ title: "x", visibility: "public" }, schema),
		).toEqual([
			'$.visibility must be one of ["visible", "hidden", "archived"]',
		]);
		const long = Array.from({ length: 20 }, (_, i) => `v${i}`);
		const [message] = validateAgainstSchema("nope", { enum: long });
		expect(message).toContain('"v14", …5 more]');
		expect(message).not.toContain('"v15"');
	});

	it("suggests the declared name for a misspelled or camelCase field", () => {
		const base = { title: "x", visibility: "visible" };
		expect(
			validateAgainstSchema({ ...base, companyId: "biz_1" }, schema),
		).toEqual([
			'$.companyId is not a declared property (did you mean "company_id"?)',
		]);
		expect(validateAgainstSchema({ ...base, titel: "y" }, schema)).toEqual([
			'$.titel is not a declared property (did you mean "title"?)',
		]);
		expect(
			validateAgainstSchema(
				{ ...base, colour: "red", flavour: "sweet" },
				schema,
			),
		).toEqual([
			"$.colour is not a declared property (declared: title, visibility, price, starts_at, labels, company_id)",
			"$.flavour is not a declared property",
		]);
		const large: import("../src/registry/types.ts").JsonSchema = {
			type: "object",
			properties: Object.fromEntries(
				Array.from({ length: 12 }, (_, i) => [
					`field_${i}`,
					{ type: "string" },
				]),
			),
			additionalProperties: false,
		};
		expect(validateAgainstSchema({ colour: "red" }, large)).toEqual([
			"$.colour is not a declared property",
		]);
	});

	it("reports the closest union variant", () => {
		expect(validateAgainstSchema("x", { oneOf: [] })).toEqual([
			"$ does not match any allowed variant (no variants)",
		]);
		const union: import("../src/registry/types.ts").JsonSchema = {
			oneOf: [
				{
					type: "object",
					properties: { a: { type: "string" }, b: { type: "string" } },
					required: ["a", "b"],
				},
				{
					type: "object",
					properties: { c: { type: "string" } },
					required: ["c"],
				},
			],
		};
		expect(validateAgainstSchema({ a: "x" }, union)).toEqual([
			"$ does not match any allowed variant ($.b is required (string))",
		]);
		// A variant of another type never wins over one of the value's type.
		const nullable: import("../src/registry/types.ts").JsonSchema = {
			oneOf: [
				{ type: "null" },
				{
					type: "object",
					properties: { a: { type: "string" }, b: { type: "string" } },
					required: ["a", "b"],
				},
			],
		};
		expect(validateAgainstSchema({}, nullable)).toEqual([
			"$ does not match any allowed variant ($.a is required (string))",
		]);
	});
});
