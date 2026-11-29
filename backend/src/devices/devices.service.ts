import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";

const PAIRING_TTL_MS = 5 * 60_000;
const DEVICE_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_DEVICES_PER_ACCOUNT = 5;

@Injectable()
export class DevicesService {
  constructor(private readonly database: DatabaseService) {}

  async createPairing(name = "Even G2") {
    const deviceName = this.name(name);
    const now = new Date();
    await this.database.devicePairing.deleteMany({ where: { expiresAt: { lte: now } } });
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    const pollToken = `pair_${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    const deviceId = randomUUID();
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomInt(10_000_000, 100_000_000).toString();
      try {
        await this.database.devicePairing.create({ data: { id, codeHash: this.hash(code), pollHash: this.hash(pollToken), name: deviceName, deviceId, expiresAt } });
        return { pairing_id: id, code, poll_token: pollToken, expires_at: expiresAt.toISOString(), poll_interval_ms: 3000 };
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") continue;
        throw error;
      }
    }
    throw new ConflictException("Failed to create a code, retry the request");
  }

  async pair(userId: string, rawCode: unknown) {
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    if (!/^\d{8}$/.test(code)) throw new BadRequestException("The code must be 8 digits");
    return this.database.$transaction(async (tx) => {
      await this.lockOwner(tx, userId);
      const now = new Date();
      const pairing = await tx.devicePairing.findFirst({ where: { codeHash: this.hash(code), expiresAt: { gt: now } } });
      if (!pairing) throw new NotFoundException("Code is invalid or expired");
      if (pairing.userId) throw new ConflictException("Code already used");
      const active = await tx.device.count({ where: { userId, revokedAt: null, expiresAt: { gt: now } } });
      const pending = await tx.devicePairing.count({ where: { userId, deliveredAt: null, expiresAt: { gt: now } } });
      if (active + pending >= MAX_DEVICES_PER_ACCOUNT) throw this.deviceLimitExceeded();
      const update = await tx.devicePairing.updateMany({ where: { id: pairing.id, userId: null, expiresAt: { gt: new Date() } }, data: { userId } });
      if (!update.count) throw new ConflictException("Code already used");
      return { status: "paired" as const, device_id: pairing.deviceId };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async pairingStatus(rawToken: unknown) {
    if (typeof rawToken !== "string" || !/^pair_[A-Za-z0-9_-]{43}$/.test(rawToken)) throw new BadRequestException("Invalid poll_token");
    const pollHash = this.hash(rawToken);
    const pairing = await this.database.devicePairing.findFirst({ where: { pollHash, expiresAt: { gt: new Date() } } });
    if (!pairing) throw new NotFoundException("Pairing session is invalid or expired");
    if (pairing.deliveredAt) return { status: "delivered" as const };
    if (!pairing.userId) return { status: "pending" as const };

    const userId = pairing.userId;
    return this.database.$transaction(async (tx) => {
      // Delivery converts a reserved pairing into an active device under the same owner lock.
      await this.lockOwner(tx, userId);
      const now = new Date();
      const update = await tx.devicePairing.updateMany({
        where: { id: pairing.id, deliveredAt: null, expiresAt: { gt: now } }, data: { deliveredAt: now },
      });
      if (!update.count) {
        const delivered = await tx.devicePairing.findFirst({ where: { id: pairing.id, deliveredAt: { not: null }, expiresAt: { gt: now } } });
        if (delivered) return { status: "delivered" as const };
        throw new NotFoundException("Pairing session is invalid or expired");
      }

      // Also enforce the limit for pairings confirmed before the quota was introduced.
      const active = await tx.device.count({ where: { userId, revokedAt: null, expiresAt: { gt: now } } });
      if (active >= MAX_DEVICES_PER_ACCOUNT) throw this.deviceLimitExceeded();
      const token = `dev_${randomBytes(32).toString("base64url")}`;
      const device = await tx.device.create({ data: {
        id: pairing.deviceId, userId, name: pairing.name,
        tokenHash: this.hash(token), expiresAt: new Date(now.getTime() + DEVICE_TTL_MS),
      } });
      return { status: "paired" as const, device_token: token, device: this.deviceApi(device) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async list(userId: string) {
    const devices = await this.database.device.findMany({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" } });
    return devices.map((device) => this.deviceApi(device));
  }

  async revoke(userId: string, deviceId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) throw new BadRequestException("Invalid deviceId");
    return this.database.$transaction(async (tx) => {
      await this.lockOwner(tx, userId);
      const pairings = await tx.devicePairing.deleteMany({ where: { deviceId, userId } });
      const device = await tx.device.updateMany({ where: { id: deviceId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
      if (!pairings.count && !device.count) throw new NotFoundException("Device not found");
      return { status: "revoked" as const };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async lockOwner(tx: Prisma.TransactionClient, userId: string) {
    await tx.$queryRaw`SELECT id FROM app_users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
  }

  private deviceLimitExceeded() {
    return new ConflictException({
      statusCode: 409, code: "device_limit_reached",
      message: `Device limit per account reached (${MAX_DEVICES_PER_ACCOUNT}). Free up a slot and retry pairing.`,
    });
  }

  private deviceApi(device: { id: string; name: string; createdAt: Date; expiresAt: Date; lastSeenAt: Date }) {
    return { id: device.id, name: device.name, created_at: device.createdAt, expires_at: device.expiresAt, last_seen_at: device.lastSeenAt };
  }

  private hash(value: string) { return createHash("sha256").update(value).digest("hex"); }

  private name(value: unknown) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 120) throw new BadRequestException("name must be 1 to 120 characters");
    return value.trim();
  }
}
