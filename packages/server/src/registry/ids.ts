const ID_PREFIX = /^([a-z][a-z0-9]{1,9})_[A-Za-z0-9]/;

/** The prefix of a Whop id, e.g. "prod" for "prod_xxx". */
export function idPrefix(value: string): string | undefined {
	return ID_PREFIX.exec(value)?.[1];
}

/**
 * Whether an input holds record ids: `id`, `<noun>_id` or `<noun>_ids`.
 * Other inputs (enum values like rev_share, titles, idempotency keys like
 * pay_retry_1) can look like ids without being one.
 */
export function isIdField(name: string): boolean {
	return name === "id" || /_ids?$/.test(name);
}
