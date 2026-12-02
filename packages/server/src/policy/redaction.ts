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
 * Secrets directory routes strip from every response, at any depth: an app's
 * production secrets, API key secrets, payment client secrets, preview passes,
 * and the security answer of a payout destination.
 */
export const HIDDEN_OUTPUTS: ReadonlySet<string> = new Set([
	"client_secret",
	"preview_token",
	"secret_key",
	"secrets",
	"security_answer",
]);

/**
 * Secrets directory routes strip from responses only inside the named parent
 * object, as "parent.field", because the field name alone is too common to
 * strip everywhere: an API key's `token`, a domain transfer's `code`, and a
 * company formation's documents and signing links, which carry the founder's
 * SSN on the EIN letter and SS-4.
 */
export const HIDDEN_NESTED_OUTPUTS: ReadonlySet<string> = new Set([
	"api_key.token",
	"company_formation.documents",
	"company_formation.signatures",
	"transfer.code",
]);
