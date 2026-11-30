/**
 * Field names directory routes neither accept nor return, at any depth:
 * government identifiers, dates of birth and card expiry. Card brand and last
 * four digits stay.
 */
export const RESTRICTED_FIELDS: ReadonlySet<string> = new Set([
	"date_of_birth",
	"exp_month",
	"exp_year",
	"ssn",
	"tax_id_value",
	"tax_identifiers",
]);

/**
 * Secrets directory routes strip from every response, at any depth.
 */
export const HIDDEN_OUTPUTS: ReadonlySet<string> = new Set([
	"client_secret",
	"preview_token",
	"secret_key",
]);

/**
 * Objects whose own `token` directory routes strip from responses. `token` is
 * too common a name to strip everywhere.
 */
export const API_KEY_OBJECTS: ReadonlySet<string> = new Set([
	"api_key",
	"default_api_key",
]);
