import { createHash, randomBytes } from "node:crypto";
import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from "@modelcontextprotocol/server";

/**
 * API keys for the gateway. A key is shown once, when it is made; the
 * configuration keeps only its hash, so the file can be committed and a
 * leaked copy of it opens nothing.
 */

export const KEY_PREFIX = "wg_";

/** A new key: `wg_` and 32 random bytes. */
export function generateKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/** What the configuration stores for a key. */
export function hashKey(key: string): string {
  return `sha256:${createHash("sha256").update(key, "utf8").digest("hex")}`;
}

export interface KeyHolder {
  /** The user the key acts as. It becomes the actor of every call. */
  name: string;
  keyHash: string;
}

/**
 * Checks a bearer token against the users' key hashes. The lookup is by the
 * hash of what was sent, so comparing never touches a stored secret, and a
 * timing difference reveals nothing about one.
 */
export function keyVerifier(holders: readonly KeyHolder[]): OAuthTokenVerifier {
  const byHash = new Map<string, string>();
  for (const holder of holders) {
    if (byHash.has(holder.keyHash)) {
      throw new Error(`Two users share one key: ${byHash.get(holder.keyHash)} and ${holder.name}.`);
    }
    byHash.set(holder.keyHash, holder.name);
  }
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const name = token.startsWith(KEY_PREFIX) ? byHash.get(hashKey(token)) : undefined;
      if (name === undefined) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown API key.");
      return {
        token,
        clientId: name,
        scopes: [],
        // Keys do not expire; the SDK refuses a token without an expiry.
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
}
