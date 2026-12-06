import { describe, expect, it } from "vitest";
import { bearerSecretMatches } from "@/lib/auth/bearer-secret";

describe("bearerSecretMatches", () => {
  const secret = "s3cr3t-value-0123456789";

  it("accepts the exact secret with a Bearer scheme, case-insensitively", () => {
    expect(bearerSecretMatches(`Bearer ${secret}`, secret)).toBe(true);
    expect(bearerSecretMatches(`bearer ${secret}`, secret)).toBe(true);
  });

  it("rejects a wrong, truncated, extended or empty secret", () => {
    expect(bearerSecretMatches("Bearer wrong", secret)).toBe(false);
    expect(bearerSecretMatches(`Bearer ${secret.slice(0, -1)}`, secret)).toBe(false);
    expect(bearerSecretMatches(`Bearer ${secret}x`, secret)).toBe(false);
    expect(bearerSecretMatches("Bearer ", secret)).toBe(false);
  });

  it("fails closed when the secret is not configured or the header is missing", () => {
    expect(bearerSecretMatches(`Bearer ${secret}`, undefined)).toBe(false);
    expect(bearerSecretMatches(`Bearer ${secret}`, "")).toBe(false);
    expect(bearerSecretMatches(null, secret)).toBe(false);
    expect(bearerSecretMatches("Bearer ", "")).toBe(false);
  });

  it("accepts a bare secret only where the caller opts in", () => {
    expect(bearerSecretMatches(secret, secret)).toBe(false);
    expect(bearerSecretMatches(secret, secret, { allowBareSecret: true })).toBe(true);
    expect(bearerSecretMatches("Basic abc", secret, { allowBareSecret: true })).toBe(false);
  });
});
