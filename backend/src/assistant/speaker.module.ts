import { Module } from "@nestjs/common";
import { SpeakerAttributionService } from "./speaker-calibration";
import { SpeakerEmbeddingService } from "./speaker-embedding.service";

@Module({
  providers: [SpeakerEmbeddingService, SpeakerAttributionService],
  exports: [SpeakerEmbeddingService, SpeakerAttributionService],
})
export class SpeakerModule {}
