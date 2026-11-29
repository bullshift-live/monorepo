import { ServiceUnavailableException } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export class McpTokenCipher {
  assertConfigured() { this.key(); }

  encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
  }

  decrypt(value: string): string {
    const [ivText, tagText, bodyText, extra] = value.split(".");
    if (!ivText || !tagText || !bodyText || extra) throw new Error("Invalid encrypted MCP data");
    const decipher = createDecipheriv("aes-256-gcm", this.key(), Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(bodyText, "base64url")), decipher.final()]).toString("utf8");
  }

  private key() {
    const encoded = process.env.MCP_TOKEN_ENCRYPTION_KEY?.trim() || "";
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32 || key.toString("base64") !== encoded)
      throw new ServiceUnavailableException("Set MCP_TOKEN_ENCRYPTION_KEY (base64 of 32 bytes)");
    return key;
  }
}
