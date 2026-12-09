import type {
	JsonSchema,
	OperationDef,
	RegistryManifest,
} from "../registry/types.ts";
import { operationKey } from "./surfaces.ts";

/** An operation whose path now serves a later version. It keeps its published name and path, and takes the input it had at the pinned version, or none. */
export interface PinnedOperation {
	readonly path?: string;
	readonly verbName?: string;
	readonly title?: string;
	readonly inputSchema?: JsonSchema;
}

/** A server that sends one API version on every call. */
export interface PinnedServer {
	readonly apiVersionDate: string;
	readonly operations: Readonly<Partial<Record<string, PinnedOperation>>>;
}

const TRACKING_NUMBER: JsonSchema = {
	description: "The carrier-assigned tracking number.",
	example: "1Z999AA10123456784",
	type: "string",
};

/** POST /shipments before 2026-12-08-1, when it took the payment instead of line items. */
export const CREATE_SHIPMENT_FOR_PAYMENT: PinnedOperation = {
	inputSchema: {
		type: "object",
		properties: {
			account_id: {
				description: "The seller's business, prefixed `biz_`.",
				example: "biz_xxxxxxxxxxxxxx",
				type: "string",
			},
			payment_id: {
				description: "The payment to attach the shipment to, prefixed `pay_`.",
				example: "pay_xxxxxxxxxxxxxx",
				type: "string",
			},
			tracking_number: TRACKING_NUMBER,
		},
		required: ["account_id", "payment_id", "tracking_number"],
		additionalProperties: false,
	},
};

/** PATCH /shipments/{id} before 2026-12-08-1, when it only replaced the tracking number. */
export const RETRACK_SHIPMENT: PinnedOperation = {
	inputSchema: {
		type: "object",
		properties: {
			id: {
				description:
					"The shipment id (`ship_`), or the payment id (`pay_`) it fulfills.",
				type: "string",
			},
			tracking_number: TRACKING_NUMBER,
		},
		required: ["id", "tracking_number"],
		additionalProperties: false,
	},
};

const NO_INPUT: JsonSchema = {
	type: "object",
	properties: {},
	required: [],
	additionalProperties: false,
};

function pinnedOperation(
	operation: OperationDef,
	pin: PinnedOperation,
): OperationDef {
	const inputSchema = pin.inputSchema ?? NO_INPUT;
	const parameters = new Set(
		operation.parameters.map((parameter) => parameter.name),
	);
	const bodyProperties = Object.keys(inputSchema.properties ?? {})
		.filter((name) => !parameters.has(name))
		.sort();
	const served: OperationDef = {
		...operation,
		path: pin.path ?? operation.path,
		verbName: pin.verbName ?? operation.verbName,
		annotations: {
			...operation.annotations,
			title: pin.title ?? operation.annotations.title,
		},
		inputSchema,
		bodySchema: undefined,
		bodyProperties,
		bodyRequired: (inputSchema.required ?? [])
			.filter((name) => bodyProperties.includes(name))
			.sort(),
		listedSchemaOmit: undefined,
		listedSchemaOnly: undefined,
	};
	// The pinned versions that took no input took no scope either.
	return pin.inputSchema
		? served
		: {
				...served,
				parameters: [],
				accountParam: null,
				requiresAccount: false,
				scopes: [],
				scopeAlternatives: [[]],
			};
}

// One registry per server and registry, so verbNaming's cache still holds across requests.
const pinnedRegistries = new WeakMap<
	RegistryManifest,
	Map<PinnedServer, RegistryManifest>
>();

export function pinnedOperations(
	operations: OperationDef[],
	pinned: PinnedServer,
): OperationDef[] {
	return operations.map((operation) => {
		const pin = pinned.operations[operationKey(operation)];
		return pin ? pinnedOperation(operation, pin) : operation;
	});
}

export function pinnedRegistry(
	registry: RegistryManifest,
	pinned: PinnedServer,
): RegistryManifest {
	const byServer =
		pinnedRegistries.get(registry) ?? new Map<PinnedServer, RegistryManifest>();
	pinnedRegistries.set(registry, byServer);
	const known = byServer.get(pinned);
	if (known) return known;
	const served = {
		...registry,
		meta: { ...registry.meta, apiVersionDate: pinned.apiVersionDate },
		operations: pinnedOperations(registry.operations, pinned),
	};
	byServer.set(pinned, served);
	return served;
}
