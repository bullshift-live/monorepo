import { Injectable, UnauthorizedException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { AuthService } from "./auth.service";
import type { Principal } from "./auth.types";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const HANDOFF_TTL_MS = 120_000;

@Injectable()
export class BrowserHandoffService {
  constructor(private readonly database: DatabaseService, private readonly auth: AuthService) {}

  async create(principal: Principal) {
    if (principal.kind !== "user") throw this.invalid();
    await this.database.browserHandoff.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS);
    for (let attempt = 0; attempt < 3; attempt++) {
      const rawCode = [...randomBytes(12)].map((byte) => CODE_ALPHABET[byte & 31]).join("");
      const origin = await this.database.appSession.findFirst({ where: { id: principal.sessionId, userId: principal.userId, expiresAt: { gt: new Date() } }, select: { id: true } });
      if (!origin) throw this.invalid();
      try {
        await this.database.browserHandoff.create({ data: {
          id: randomUUID(), codeHash: this.hash(rawCode), userId: principal.userId,
          sessionId: principal.sessionId, expiresAt,
        } });
        return { code: rawCode.match(/.{4}/g)!.join("-"), expires_at: expiresAt.toISOString() };
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "P2002")) throw error;
      }
    }
    throw this.invalid();
  }

  async claim(rawCode: unknown) {
    if (typeof rawCode !== "string" || rawCode.length > 64) throw this.invalid();
    const code = rawCode.replace(/[- ]/g, "").toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code)) throw this.invalid();

    const session = await this.database.$transaction(async (tx) => {
      const handoff = await tx.browserHandoff.findFirst({ where: { codeHash: this.hash(code), expiresAt: { gt: new Date() } } });
      if (!handoff) throw this.invalid();
      const origin = await tx.appSession.findFirst({ where: { id: handoff.sessionId, userId: handoff.userId, expiresAt: { gt: new Date() } }, select: { id: true } });
      if (!origin) throw this.invalid();

      // Lock parent session before deleting the child to match logout's FK cascade.
      // Concurrent claims may both read the code, but only one can consume it.
      const consumed = await tx.browserHandoff.deleteMany({ where: { id: handoff.id, expiresAt: { gt: new Date() } } });
      if (!consumed.count) throw this.invalid();

      const token = `usr_${randomBytes(32).toString("base64url")}`;
      const created = await tx.appSession.create({ data: { id: randomUUID(), userId: handoff.userId, tokenHash: this.hash(token) } });
      return { userId: handoff.userId, token, expiresAt: created.expiresAt };
    });
    return {
      access_token: session.token,
      token_type: "Bearer",
      expires_at: session.expiresAt,
      user: await this.auth.me(session.userId),
    };
  }

  private hash(value: string) {
    return createHash("sha256").update(value).digest("hex");
  }

  private invalid() {
    return new UnauthorizedException("Transition code is invalid, used or expired");
  }
}
