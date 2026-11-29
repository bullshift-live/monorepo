import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { SpeakerAttributionService, type SpeakerCalibration } from "../assistant/speaker-calibration";
import { SpeakerEmbeddingService } from "../assistant/speaker-embedding.service";
import { RateLimitService } from "../common/rate-limit.service";
import { uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { decodeSpeakerAudio, MAX_ENROLLMENT_SECONDS, SPEAKER_SAMPLE_RATE } from "./audio-decode";

export { SPEAKER_UPLOAD_BYTES as MAX_PROFILE_AUDIO_BYTES } from "./audio-decode";

type Status = { has_profile: boolean };

@Injectable()
export class SpeakerProfileService {
  constructor(
    private readonly db: DatabaseService,
    private readonly speaker: SpeakerAttributionService,
    private readonly encoder: SpeakerEmbeddingService,
    private readonly limits: RateLimitService,
  ) {}

  get modelId() { return this.encoder.modelId; }

  private target(userId: string, personId: string | null) {
    if (personId === null) return { table: Prisma.sql`app_users`, filter: Prisma.sql`id = ${userId}::uuid` };
    uuidField(personId, "person_id");
    return { table: Prisma.sql`people`, filter: Prisma.sql`id = ${personId}::uuid AND user_id = ${userId}::uuid` };
  }

  async status(userId: string, personId: string | null): Promise<Status> {
    const { table, filter } = this.target(userId, personId);
    const [row] = await this.db.$queryRaw<Status[]>`
      SELECT speaker_profiles ? ${this.encoder.modelId} AS has_profile FROM ${table} WHERE ${filter}
    `;
    if (!row) throw new NotFoundException("Profile owner not found");
    return row;
  }

  async saveAudio(userId: string, personId: string | null, file: Buffer): Promise<Status> {
    this.limits.check(`speaker-profile:upload:${userId}`, 10, 60_000);
    await this.status(userId, personId);
    const profile = await this.buildAudioProfile(file);
    const { table, filter } = this.target(userId, personId);
    const count = await this.db.$executeRaw`
      UPDATE ${table} SET speaker_profiles = jsonb_set(speaker_profiles, ARRAY[${profile.model}]::text[], ${JSON.stringify(profile)}::jsonb)
      WHERE ${filter}
    `;
    if (!count) throw new NotFoundException("Profile owner not found");
    return { has_profile: true };
  }

  async remove(userId: string, personId: string | null): Promise<Status> {
    const { table, filter } = this.target(userId, personId);
    const count = await this.db.$executeRaw`
      UPDATE ${table} SET speaker_profiles = speaker_profiles - ${this.encoder.modelId}::text WHERE ${filter}
    `;
    if (!count) throw new NotFoundException("Profile owner not found");
    return { has_profile: false };
  }

  async saveIfAbsent(tx: Prisma.TransactionClient, userId: string, personId: string, profile: SpeakerCalibration): Promise<boolean> {
    const count = await tx.$executeRaw`
      UPDATE people SET speaker_profiles = jsonb_set(speaker_profiles, ARRAY[${profile.model}]::text[], ${JSON.stringify(profile)}::jsonb)
      WHERE id = ${personId}::uuid AND user_id = ${userId}::uuid AND NOT (speaker_profiles ? ${profile.model})
    `;
    return count > 0;
  }

  async buildAudioProfile(file: Buffer): Promise<SpeakerCalibration> {
    const pcm = await decodeSpeakerAudio(file, MAX_ENROLLMENT_SECONDS);
    return this.speaker.calibrateRecording(pcm, SPEAKER_SAMPLE_RATE);
  }
}
