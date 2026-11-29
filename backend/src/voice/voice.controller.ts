import {
  CanActivate,
  Controller,
  Injectable,
  NotFoundException,
  UseGuards,
  Get,
  HttpException,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { AppConfigService, MAX_AUDIO_BYTES } from "../config/app-config.service";
import { VoiceService } from "./voice.service";

@Injectable()
class VoiceDiagnosticsGuard implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate() {
    if (!this.config.voiceDiagnosticsEnabled) throw new NotFoundException();
    return true;
  }
}

@Controller()
export class VoiceController {
  constructor(private readonly voice: VoiceService) {}

  @Get("api/health")
  health() {
    return this.voice.health();
  }

  @Post("api/voice")
  @UseGuards(VoiceDiagnosticsGuard)
  @UseInterceptors(
    FileInterceptor("audio", {
      limits: { fileSize: MAX_AUDIO_BYTES, files: 1, fields: 3 },
    })
  )
  async chat(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() request: Request,
    @Res() response: Response
  ) {
    if (!file) throw new HttpException("Attach an audio recording", 400);
    const model = this.field(request.body?.model, "model", 160);
    const systemPrompt = this.field(
      request.body?.system_prompt,
      "system_prompt",
      4000
    );
    const conversation = this.parseConversation(request.body?.conversation);
    const abort = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) abort.abort();
    });
    response.status(200);
    response.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    response.flushHeaders();
    try {
      for await (const item of this.voice.respond(
        {
          buffer: file.buffer,
          mimeType: file.mimetype,
          fileName: file.originalname,
        },
        { model, systemPrompt, conversation },
        abort.signal
      )) {
        if (abort.signal.aborted || response.destroyed) break;
        if (
          !response.write(
            `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`
          )
        ) {
          await new Promise<void>((resolve) => response.once("drain", resolve));
        }
      }
    } catch (error) {
      if (!abort.signal.aborted && !response.destroyed) {
        const message =
          error instanceof Error ? error.message : "Unknown error";
        response.write(
          `event: error\ndata: ${JSON.stringify({ message })}\n\n`
        );
      }
    } finally {
      if (!response.destroyed) response.end();
    }
  }

  private field(value: unknown, name: string, maxLength: number): string {
    if (value === undefined || value === "") return "";
    if (typeof value !== "string" || value.length > maxLength)
      throw new HttpException(`Invalid field ${name}`, 400);
    return value;
  }

  private parseConversation(
    value: unknown
  ): Array<{ role: "user" | "assistant"; content: string }> {
    if (value === undefined || value === "") return [];
    if (typeof value !== "string")
      throw new HttpException("Invalid conversation history", 400);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new HttpException("Invalid conversation history", 400);
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length > 20 ||
      parsed.some(
        (message) =>
          !message ||
          !["user", "assistant"].includes(message.role) ||
          typeof message.content !== "string" ||
          message.content.length > 12000
      )
    )
      throw new HttpException("Invalid conversation history", 400);
    return parsed;
  }
}
