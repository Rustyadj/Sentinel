import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Does an `Authorization` header carry this shared secret?
 *
 * For the server-to-server secrets (voice worker, chat channels, scheduler
 * sweeps). A plain `!==` returns as soon as a character differs, which leaks
 * how much of a guess was right through response timing. Both sides are
 * hashed first, so the comparison is constant-time and also leaks no length.
 *
 * Accepts `Bearer <secret>` (scheme case-insensitive). `allowBareSecret`
 * additionally accepts the secret with no scheme, for callers that were
 * already configured that way.
 */
export function bearerSecretMatches(authorization: string | null | undefined, secret: string | null | undefined, options: { allowBareSecret?: boolean } = {}): boolean {
  if (!secret || !authorization) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const supplied = match ? match[1] : options.allowBareSecret ? authorization : null;
  if (!supplied) return false;
  return timingSafeEqual(digest(supplied), digest(secret));
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
