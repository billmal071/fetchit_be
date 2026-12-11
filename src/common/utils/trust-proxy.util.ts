import { isIP } from 'node:net';

const KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

const isValidEntry = (entry: string): boolean => {
  if (KEYWORDS.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
};

/**
 * Accepts `false`, a hop count (`1`), or a comma-separated list of
 * `loopback` / `linklocal` / `uniquelocal` / IP / CIDR entries. `true` is
 * rejected on purpose: it trusts every hop, so any client could forge
 * X-Forwarded-For and pick its own rate-limit bucket.
 */
export function isValidTrustProxy(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === 'false' || /^\d+$/.test(trimmed)) return true;
  const entries = trimmed.split(',').map((entry) => entry.trim());
  return entries.every((entry) => entry !== '' && isValidEntry(entry));
}

/** Converts a validated TRUST_PROXY string into the value Express's `trust proxy` setting expects. */
export function parseTrustProxy(value: string): boolean | number | string {
  const trimmed = value.trim();
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/**
 * Applies the TRUST_PROXY setting (default `loopback`, matching nginx on
 * 127.0.0.1). Shared by main.ts and the HTTP throttling test so both exercise
 * the same wiring.
 */
export function applyTrustProxy(
  app: { set(setting: string, value: unknown): unknown },
  value: string | undefined = process.env.TRUST_PROXY,
): void {
  app.set('trust proxy', parseTrustProxy(value?.trim() || 'loopback'));
}
