import { RateLimitService } from "../common/rate-limit.service";
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { record, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { checkDriveToken, downloadDriveFile, readDriveMaterial } from "./google-drive-provider";

type DriveSelection = { fileId: string; resourceKey?: string; token: string };

function readDriveSelection(input: unknown): DriveSelection {
  const { file_id: fileId, resource_key: resourceKey, access_token: token, ...extra } = record(input);
  const idPattern = /^[A-Za-z0-9_-]{1,256}$/;
  if (Object.keys(extra).length || typeof fileId !== "string" || !idPattern.test(fileId)
      || (resourceKey !== undefined && (typeof resourceKey !== "string" || !idPattern.test(resourceKey)))
      || typeof token !== "string" || token.length > 4096 || !/^[A-Za-z0-9._~+/-]{1,4096}=*$/.test(token)) {
    throw new BadRequestException("Invalid file selection");
  }
  return { fileId, resourceKey, token };
}

export function readCalendarDriveFiles(input: unknown): DriveSelection[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 5) throw new BadRequestException("Choose up to five Drive files");
  const files = input.map(readDriveSelection);
  if (new Set(files.map(file => file.fileId)).size !== files.length) throw new BadRequestException("Duplicate Drive file");
  return files;
}

function pickerConfig() {
  const client_id = process.env.GOOGLE_CLIENT_ID?.trim();
  const app_id = process.env.GOOGLE_PICKER_APP_ID?.trim();
  const api_key = process.env.GOOGLE_PICKER_API_KEY?.trim();
  if (!client_id || !app_id || !api_key) throw new ServiceUnavailableException("Google Drive Picker is not configured");
  return { client_id, app_id, api_key };
}

@Injectable()
export class GoogleDriveService {
  constructor(private readonly database: DatabaseService, private readonly limits: RateLimitService) {}

  private async identity(userId: string) {
    const identity = await this.database.authIdentity.findUnique({ where: { userId_provider: { userId, provider: "google" } },
      select: { subject: true, email: true } });
    if (!identity) throw new ConflictException("Link a Google account first");
    return identity;
  }

  async config(userId: string) {
    const config = pickerConfig();
    const { email } = await this.identity(userId);
    return { ...config, ...(email && { email }) };
  }

  async prepareSelectedFile(userId: string, input: unknown, maxBytes: number) {
    const { fileId, resourceKey, token } = readDriveSelection(input);
    const { subject } = await this.identity(userId);
    return { fileId, subject, download: async () => {
      const deadline = AbortSignal.timeout(20_000);
      await checkDriveToken(token, pickerConfig().client_id, subject, deadline);
      return downloadDriveFile(fileId, resourceKey, token, deadline, maxBytes);
    } };
  }

  async importSelectedFiles(userId: string, meetingId: string, files: DriveSelection[]) {
    for (const file of files) {
      this.limits.check(`drive-import:${userId}`, 15, 60_000);
      await this.importFile(userId, meetingId, file);
    }
  }

  async import(userId: string, rawId: string, input: unknown) {
    return this.importFile(userId, uuidField(rawId, "meeting_id"), readDriveSelection(input));
  }

  private async importFile(userId: string, meetingId: string, { fileId, resourceKey, token }: DriveSelection) {
    const meeting = await this.database.meeting.findFirst({ where: { id: meetingId, userId }, select: { status: true } });
    if (!meeting) throw new NotFoundException("Meeting not found");
    if (meeting.status !== "draft") throw new ConflictException("Only a draft meeting can import Drive materials");
    const { subject } = await this.identity(userId);
    const originKey = `drive:${subject}:${fileId}`;
    const where = { meetingId_originKey: { meetingId, originKey } };
    const select = { id: true, content: true, filename: true, title: true };
    const initial = await this.database.meetingMaterial.findUnique({ where, select });
    const deadline = AbortSignal.timeout(20_000);
    await checkDriveToken(token, pickerConfig().client_id, subject, deadline);
    const material = await readDriveMaterial(fileId, resourceKey, token, deadline);
    const title = material.filename.slice(0, 200);
    return this.database.$transaction(async tx => {
      const identity = await tx.$queryRaw<{ subject: string }[]>`
        SELECT subject FROM auth_identities WHERE user_id = ${userId}::uuid AND provider = 'google' AND subject = ${subject} FOR SHARE
      `;
      if (!identity.length) throw new ConflictException("Linked Google account changed during import");
      const [current] = await tx.$queryRaw<{status: string}[]>`
        SELECT status FROM meetings WHERE id = ${meetingId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
      `;
      if (!current) throw new NotFoundException("Meeting not found");
      if (current.status !== "draft") throw new ConflictException("Only a draft meeting can import Drive materials");
      // Local removal can run independently of the meeting lock. Lock the material itself
      // before deciding whether to refresh it or report a concurrent change.
      const [previous] = await tx.$queryRaw<{id: string; content: string | null; filename: string | null; title: string}[]>`
        SELECT id, content, filename, title FROM meeting_materials
        WHERE meeting_id = ${meetingId}::uuid AND origin_key = ${originKey} FOR UPDATE
      `;
      if (previous && previous.content === material.content && previous.filename === material.filename && previous.title === title) {
        return { material_id: previous.id };
      }
      if (previous?.id !== initial?.id || previous?.content !== initial?.content
          || previous?.filename !== initial?.filename || previous?.title !== initial?.title) {
        throw new ConflictException("Drive material changed during import. Choose the file again.");
      }
      let id: string;
      if (previous) {
        id = previous.id;
        await tx.meetingMaterial.update({ where: { id }, data: {
          ...material, title, indexStatus: "pending", indexFailures: 0, indexRetryAt: null, indexAttemptId: null, indexStartedAt: null, indexError: null,
        } });
        await tx.materialChunk.deleteMany({ where: { materialId: id } });
      } else {
        if (await tx.meetingMaterial.count({ where: { meetingId } }) >= 50) throw new ConflictException("Meeting material limit reached");
        id = randomUUID();
        await tx.meetingMaterial.create({ data: { id, meetingId, originKey, ...material, title, type: "file", status: "ready" } });
      }
      await tx.meetingBriefing.deleteMany({ where: { meetingId } });
      return { material_id: id };
    });
  }
}
