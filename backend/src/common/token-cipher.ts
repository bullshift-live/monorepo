import { ServiceUnavailableException } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export class TokenCipher {
  constructor(private readonly keyVariable: string) {}
  assertConfigured() {
    this.key();
  }

  encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
  }

  decrypt(value: string): string {
    const [iv, tag, body] = value.split(".").map((part) => Buffer.from(part, "base64url"));
    const cipher = createDecipheriv("aes-256-gcm", this.key(), iv);
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(body), cipher.final()]).toString("utf8");
  }

  private key() {
    const encoded = process.env[this.keyVariable]?.trim() || "";
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32 || key.toString("base64") !== encoded)
      throw new ServiceUnavailableException(`Set ${this.keyVariable} (base64 of 32 bytes)`);
    return key;
  }
}
