/**
 * Encrypts a secret that has to be read back later (a third-party API key).
 *
 * AES-256-GCM with a random 96-bit nonce per value. The key is derived from APP_SECRET
 * with HKDF and a fixed purpose label, so this key is never the same bytes as the one
 * that signs links. Sealed values look like "v1.<nonce>.<ciphertext>.<tag>" (base64url).
 * Rotating APP_SECRET makes stored values unreadable: open() then returns null and the
 * integration reports itself as disconnected instead of failing in some stranger way.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { env } from "@/lib/env";

const VERSION = "v1";

function keyFor(purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", env.appSecret, "signgate.secret-box", purpose, 32));
}

export function seal(plain: string, purpose: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(purpose), nonce);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, nonce.toString("base64url"), body.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** The secret, or null when the value is malformed, was tampered with, or was sealed under another APP_SECRET. */
export function open(sealed: unknown, purpose: string): string | null {
  if (typeof sealed !== "string") return null;
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const nonce = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[3], "base64url");
    if (nonce.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", keyFor(purpose), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(parts[2], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
