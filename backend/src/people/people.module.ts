import { Module } from "@nestjs/common";
import { SpeakerModule } from "../assistant/speaker.module";
import { SpeakerProfileController } from "./speaker-profile.controller";
import { SpeakerProfileService } from "./speaker-profile.service";
import { CommitmentsController } from "./commitments.controller";
import { CommitmentsService } from "./commitments.service";
import { PortraitAboutService } from "./portrait-about.service";
import { OpenRouterModule } from "../llm/openrouter.module";
import { PeopleController } from "./people.controller";
import { PeopleService } from "./people.service";

@Module({
  imports: [SpeakerModule, OpenRouterModule],
  controllers: [PeopleController, CommitmentsController, SpeakerProfileController],
  providers: [PortraitAboutService, PeopleService, CommitmentsService, SpeakerProfileService],
  exports: [PeopleService, CommitmentsService, SpeakerProfileService],
})
export class PeopleModule {}
