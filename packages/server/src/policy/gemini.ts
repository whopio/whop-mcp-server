import type { JsonSchema, ToolAnnotations } from "../registry/types.ts";
import {
	CREATE_SHIPMENT_FOR_PAYMENT,
	type PinnedServer,
	RETRACK_SHIPMENT,
} from "./pins.ts";
import geminiV1 from "./gemini-v1.json" with { type: "json" };

export interface GeminiFrozenTool {
	readonly description: string;
	readonly inputSchema: JsonSchema;
	readonly annotations: ToolAnnotations;
	/**
	 * Creates a listing or a price, which the route saves hidden so customers
	 * don't see it until a confirmed update makes it visible.
	 */
	readonly createsHidden?: boolean;
}

export interface GeminiFrozenListing {
	readonly version: string;
	readonly instructions: string;
	readonly tools: Readonly<Partial<Record<string, GeminiFrozenTool>>>;
}

/**
 * Frozen v1 contract for the Google Connected Apps listing (`/gemini/mcp/v1`).
 *
 * Google snapshots the tool list, schemas, and instructions at publish time
 * and disables apps whose schemas drift. Serving the frozen schemas directly
 * insulates `/gemini/mcp/v1` from routine OpenAPI copy or additive enum edits
 * while compatibility tests still fail if a backend change breaks any v1 input.
 * A breaking or additive listing change ships as `/gemini/mcp/v2`.
 */
export const GEMINI_V1_LISTING: GeminiFrozenListing = geminiV1;

// Google snapshotted v1 at API version 2026-11-30, so the v1 server sends that version. A /gemini/mcp/v2 listing moves it.
export const GEMINI_V1_SERVER: PinnedServer = {
	apiVersionDate: "2026-11-30",
	operations: {
		"GET /stats/{metric}/time_series": {
			path: "/stats/time_series",
			verbName: "list_time_series_metrics",
		},
		"POST /shipments": CREATE_SHIPMENT_FOR_PAYMENT,
		"PATCH /shipments/{id}": RETRACK_SHIPMENT,
	},
};

export const GEMINI_TOOLS: Readonly<Partial<Record<string, GeminiFrozenTool>>> =
	GEMINI_V1_LISTING.tools;
