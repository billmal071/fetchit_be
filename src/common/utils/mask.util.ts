/**
 * Masks an email address for log lines: `jane@example.com` -> `j***@example.com`.
 * Keeps the first character and the domain, enough to correlate a delivery
 * with a support request without writing the address itself to the log.
 * Anything that is not shaped like an address is masked entirely; a list of
 * recipients is masked one by one.
 */
export function maskEmail(email: string | readonly string[] | null | undefined): string {
  if (Array.isArray(email)) {
    return email.map((entry) => maskEmail(entry as string)).join(', ');
  }
  if (typeof email !== 'string') {
    return '***';
  }
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at < 1 || at === trimmed.length - 1) {
    return '***';
  }
  return `${trimmed[0]}***${trimmed.slice(at)}`;
}
