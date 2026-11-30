import { GEMINI_TOOLS, GEMINI_V1_LISTING } from "../policy/gemini.ts";
import { operationKey } from "../policy/surfaces.ts";
import type { OperationDef } from "../registry/types.ts";
import { WhopMcpError } from "./errors.ts";

export const GEMINI_INSTRUCTIONS = GEMINI_V1_LISTING.instructions;

/**
 * Pins each Gemini operation's wire-visible schema, description, annotations,
 * and account requirement to the frozen v1 contract. Because `inputSchema` is
 * narrowed here (and `bodySchema` cleared), `tools/list`, `Dispatcher.validate`,
 * `enforceAccountBinding`, and `withNotFoundHint` all share one source of truth.
 */
export function geminiOperations(operations: OperationDef[]): OperationDef[] {
	return operations.flatMap((operation) => {
		const frozen = GEMINI_TOOLS[operationKey(operation)];
		if (!frozen) return [];
		const requiresAccount = Boolean(
			operation.accountParam &&
			frozen.inputSchema.required?.includes(operation.accountParam),
		);
		return [
			{
				...operation,
				description: frozen.description,
				inputSchema: frozen.inputSchema,
				bodySchema: undefined,
				requiresAccount,
				accountAlternatives: undefined,
				annotations: frozen.annotations,
			},
		];
	});
}

export function geminiValidateCall(
	operation: OperationDef,
	args: Record<string, unknown>,
): void {
	const frozen = GEMINI_TOOLS[operationKey(operation)];
	if (frozen?.createsHidden && Object.hasOwn(args, "visibility")) {
		throw new WhopMcpError(
			"invalid_input",
			`${operation.verbName} doesn't take visibility on this connection, so nothing was sent. What this creates is saved hidden and made visible with a later update.`,
		);
	}
}

export function geminiFixedBody(
	operation: OperationDef,
): Record<string, unknown> | undefined {
	const frozen = GEMINI_TOOLS[operationKey(operation)];
	return frozen?.createsHidden ? { visibility: "hidden" } : undefined;
}
