import type { RegistryManifest } from "../registry/types.ts";
import { operationKey } from "./surfaces.ts";

/** A server that sends one API version on every call. An operation whose path now serves a later one keeps its published name. */
export interface PinnedServer {
	readonly apiVersionDate: string;
	readonly operations: Readonly<
		Partial<Record<string, { verbName: string; title?: string }>>
	>;
}

// One registry per server and registry, so verbNaming's cache still holds across requests.
const pinnedRegistries = new WeakMap<
	RegistryManifest,
	Map<PinnedServer, RegistryManifest>
>();

export function pinnedRegistry(
	registry: RegistryManifest,
	pinned: PinnedServer,
): RegistryManifest {
	const byServer =
		pinnedRegistries.get(registry) ?? new Map<PinnedServer, RegistryManifest>();
	pinnedRegistries.set(registry, byServer);
	const known = byServer.get(pinned);
	if (known) return known;
	const operations = registry.operations.map((operation) => {
		const pin = pinned.operations[operationKey(operation)];
		// The pinned versions of these operations took no input and no scope.
		return pin
			? {
					...operation,
					verbName: pin.verbName,
					annotations: {
						...operation.annotations,
						title: pin.title ?? operation.annotations.title,
					},
					inputSchema: {
						type: "object",
						properties: {},
						required: [],
						additionalProperties: false,
					},
					bodySchema: undefined,
					accountParam: null,
					requiresAccount: false,
					scopes: [],
					scopeAlternatives: [[]],
				}
			: operation;
	});
	const served = {
		...registry,
		meta: { ...registry.meta, apiVersionDate: pinned.apiVersionDate },
		operations,
	};
	byServer.set(pinned, served);
	return served;
}
