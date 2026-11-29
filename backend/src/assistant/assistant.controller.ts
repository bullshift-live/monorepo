import { LiveAudioTest } from "./live-audio-test";
import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards, ForbiddenException, BadRequestException, HttpCode } from "@nestjs/common";
import { AuthGuard, ReadAccessGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { AssistantService } from "./assistant.service";

@Controller("api/assistant/sessions")
@UseGuards(ReadAccessGuard)
export class AssistantController {
  constructor(private readonly assistant:AssistantService,private readonly limits:RateLimitService){}
  @Post() create(@Req() req:PrincipalRequest){this.limits.check(`assistant-create:${req.auth.userId}`,20,60000);return this.assistant.create(req.auth.userId);}
  @Get(":id") get(@Req() req:PrincipalRequest,@Param("id") id:string){return this.assistant.get(req.auth.userId,id);}
  @Get(":id/events") events(@Req() req:PrincipalRequest,@Param("id") id:string,@Query("after") after="0"){
    const cursor=Number(after);if(!Number.isSafeInteger(cursor)||cursor<0)throw new BadRequestException("Invalid after");
    return this.assistant.events(req.auth.userId,id,cursor);
  }
  @Post(":id/close") @HttpCode(200) close(@Req() req:PrincipalRequest,@Param("id") id:string){return this.assistant.close(req.auth.userId,id);}
}

@Controller("api/meetings/:meetingId/live-sessions")
@UseGuards(ReadAccessGuard)
export class MeetingLiveController {
  constructor(private readonly assistant:AssistantService,private readonly limits:RateLimitService, private readonly audioTest:LiveAudioTest){}
  @Post()
  async create(@Req() req:PrincipalRequest,@Param("meetingId") meetingId:string){
    this.limits.check(`meeting-live-create:${req.auth.userId}`,20,60000);
    const session=await this.assistant.createForMeeting(req.auth.userId,meetingId);
    return {session_id:session.id,meeting_id:session.meeting_id,status:session.status,expires_at:session.expires_at,reused:Boolean((session as typeof session & {reused?:boolean}).reused)};
  }
  @Get()
  sessions(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string) {
    return this.assistant.listForMeeting(req.auth.userId, meetingId);
  }
  @Get(":sessionId")
  async get(@Req() req:PrincipalRequest,@Param("meetingId") meetingId:string,@Param("sessionId") sessionId:string){
    const session=await this.assistant.getForMeeting(req.auth.userId,meetingId,sessionId);
    return {session_id:session.id,meeting_id:session.meeting_id,status:session.status,expires_at:session.expires_at};
  }
  @Post(":sessionId/audio-test") @UseGuards(AuthGuard)
  async startTest(@Req() req:PrincipalRequest,@Param("meetingId") meeting:string,@Param("sessionId") session:string) {
    await this.assistant.getForMeeting(req.auth.userId,meeting,session);
    return this.audioTest.start(req.auth.userId,meeting,session);
  }
  @Post(":sessionId/audio-test/:id/chunk") @UseGuards(AuthGuard)
  chunk(@Req() req:PrincipalRequest,@Param("meetingId") meeting:string,@Param("sessionId") session:string,
    @Param("id") id:string,@Body() body:{offset:number;pcm:string;gaps?:unknown}) {
    return this.audioTest.append(req.auth.userId,meeting,session,id,body?.offset,body?.pcm,body?.gaps);
  }
  @Post(":sessionId/audio-test/:id/stop") @UseGuards(AuthGuard)
  stopTest(@Req() req:PrincipalRequest,@Param("meetingId") meeting:string,@Param("sessionId") session:string,@Param("id") id:string) {
    return this.audioTest.stop(req.auth.userId,meeting,session,id);
  }
  @Post(":sessionId/speaker-calibration")
  @HttpCode(200)
  async calibrate(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string,
    @Param("sessionId") sessionId: string, @Body() body: unknown) {
    this.limits.check(`speaker-calibration:${req.auth.userId}`, 5, 60_000);
    await this.assistant.getForMeeting(req.auth.userId, meetingId, sessionId);
    const save = body != null && typeof body === "object" && "save_to_account" in body && body.save_to_account === true;
    if (save && req.auth.kind !== "user") throw new ForbiddenException("Account sign-in required");
    return this.assistant.calibrateSpeaker(req.auth.userId, sessionId, body, save);
  }
  @Get(":sessionId/events")
  async events(@Req() req:PrincipalRequest,@Param("meetingId") meetingId:string,@Param("sessionId") sessionId:string,@Query("after") after="0"){
    const cursor=Number(after);if(!Number.isSafeInteger(cursor)||cursor<0)throw new BadRequestException("Invalid after");
    await this.assistant.getForMeeting(req.auth.userId,meetingId,sessionId);
    return this.assistant.events(req.auth.userId,sessionId,cursor);
  }
  @Patch(":sessionId/speaker-labels")
  @UseGuards(AuthGuard)
  label(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string, @Param("sessionId") sessionId: string, @Body() body: unknown) {
    this.limits.check(`speaker-label:${req.auth.userId}`, 30, 60_000);
    return this.assistant.labelSpeaker(req.auth.userId, meetingId, sessionId, body);
  }
}
