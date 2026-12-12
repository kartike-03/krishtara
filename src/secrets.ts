import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Encryption for the Instagram access token at rest (AES-256-GCM). The key comes from the
 * KISHTARA_TOKEN_KEY environment variable, never from the database, so a copy of the database
 * alone does not reveal the token. `npm run instagram:key` writes a random key to .env.
 */
export function tokenKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.KISHTARA_TOKEN_KEY?.trim();
  if (!raw || raw.length < 32) return null;
  const decoded = /^[A-Za-z0-9+/=_-]+$/.test(raw) ? Buffer.from(raw, "base64url") : null;
  return decoded?.length === 32 ? decoded : createHash("sha256").update(raw).digest();
}

export const newKey = () => randomBytes(32).toString("base64url");

/** Binds the ciphertext to its owner, so a token copied to another row does not decrypt. */
export function seal(key: Buffer, plaintext: string, owner: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(owner));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

export function unseal(key: Buffer, sealed: string, owner: string): string {
  const [version, iv, tag, data] = sealed.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("The stored token is not in a known format.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(owner));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("The stored token could not be decrypted. KISHTARA_TOKEN_KEY may have changed: connect Instagram again.");
  }
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
