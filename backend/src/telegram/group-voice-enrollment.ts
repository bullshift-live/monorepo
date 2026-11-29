import { BadRequestException, Logger, PayloadTooLargeException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { consensus } from "../assistant/voice-consensus";
import type { SpeakerCalibration } from "../assistant/speaker-calibration";
import { observeStage, type StageOutcome } from "../common/metrics";
import type { DatabaseService } from "../database/database.service";
import type { SpeakerProfileService } from "../people/speaker-profile.service";
import type { TelegramClientService } from "./telegram-client.service";
import type { Peer } from "./telegram-context-page";

type Job = {id:string; user_id:string; person_id:string; session_id:string; grant_id:string; chat_id:string;
  peer:Peer; message_id:number; sender_id:string; sent_at:Date; voice_document_id:string};
type Sample = {hash:string; profile:SpeakerCalibration};

// Only enroll a linked participant of the account that granted access to this group.
const scope = Prisma.sql`FROM telegram_group_notification_messages n
  JOIN telegram_active_group_notification_messages a ON a.id=n.id
  JOIN people_identities i ON i.user_id=a.user_id AND i.provider='telegram' AND i.external_id=a.sender_id
  JOIN people p ON p.id=i.person_id AND p.user_id=a.user_id`;

export async function processGroupVoice(db:DatabaseService, telegram:TelegramClientService, profiles:SpeakerProfileService) {
  const token=randomUUID();
  const [job]=await db.$queryRaw<Job[]>`WITH due AS (
    SELECT n.id,a.user_id,p.id AS person_id,a.peer ${scope}
    WHERE n.voice_document_id IS NOT NULL AND NOT n.outgoing AND n.sender_id ~ '^[1-9][0-9]*$'
      AND n.voice_enrollment_due<=now() AND NOT(p.speaker_profiles ? ${profiles.modelId})
    ORDER BY n.voice_enrollment_due,n.message_id LIMIT 1 FOR UPDATE OF n SKIP LOCKED)
    UPDATE telegram_group_notification_messages n SET voice_enrollment_due=now()+interval '2 minutes',
      voice_enrollment_token=${token}::uuid FROM due WHERE n.id=due.id RETURNING n.*,due.user_id,due.person_id,due.peer`;
  if (!job) return false;
  const start=Date.now();
  let outcome:StageOutcome="skipped";
  try {
    const audio=await telegram.readInvitationVoice({sessionId:job.session_id,grantId:job.grant_id,chatId:job.chat_id,peer:job.peer},
      {id:job.message_id,voiceDocumentId:job.voice_document_id,date:Math.floor(job.sent_at.getTime()/1000),speaker:"contact",senderId:job.sender_id},true);
    let sample:Sample|undefined;
    if (audio) {
      try { sample={hash:createHash("sha256").update(audio).digest("hex"),profile:await profiles.buildAudioProfile(audio)}; }
      catch(e) { if (!(e instanceof BadRequestException || e instanceof PayloadTooLargeException)) throw e; }
    }
    await db.$transaction(async tx=>{
      const [active]=await tx.$queryRaw<{id:string}[]>`SELECT p.id ${scope}
        JOIN telegram_personal_invitation_cursors c ON c.grant_id=a.grant_id AND c.session_id=a.session_id AND c.chat_id=a.chat_id
        JOIN telegram_sessions sess ON sess.id=a.session_id JOIN app_users owner ON owner.id=a.user_id
        WHERE n.id=${job.id}::uuid AND n.voice_enrollment_token=${token}::uuid
        AND p.id=${job.person_id}::uuid AND a.grant_id=${job.grant_id}::uuid AND NOT(p.speaker_profiles ? ${profiles.modelId})
        FOR UPDATE OF n,p FOR SHARE OF i,c,sess,owner`;
      if(!active)return;
      await tx.$executeRaw`UPDATE telegram_group_notification_messages SET voice_enrollment_due=NULL,voice_enrollment_token=NULL,
        voice_enrollment_person=${job.person_id}::uuid,voice_enrollment_sample=${sample?JSON.stringify(sample):null}::jsonb
        WHERE id=${job.id}::uuid`;
      if (!sample) return;
      const candidates=await tx.$queryRaw<{id:string;sample:Sample}[]>`SELECT id,voice_enrollment_sample AS sample
        FROM telegram_group_notification_messages WHERE grant_id=${job.grant_id}::uuid AND sender_id=${job.sender_id}
        AND voice_enrollment_person=${job.person_id}::uuid AND voice_enrollment_sample->'profile'->>'model'=${profiles.modelId}
        ORDER BY message_id DESC`;
      const distinct=new Map<string,SpeakerCalibration>();
      const discard:string[]=[];
      for(const c of candidates){
        if(distinct.size===10 || distinct.has(c.sample.hash)) discard.push(c.id);
        else distinct.set(c.sample.hash,c.sample.profile);
      }
      const profile=consensus([...distinct.values()],5);
      if(profile && await profiles.saveIfAbsent(tx,job.user_id,job.person_id,profile)){
        discard.push(...candidates.map(c=>c.id)); outcome="ok";
      }
      if(discard.length) await tx.$executeRaw`UPDATE telegram_group_notification_messages SET voice_enrollment_sample=NULL WHERE id=ANY(${discard}::uuid[])`;
    });
  } catch(error) {
    outcome="retry";
    const flood=Number((error as {seconds?:number})?.seconds);
    const delay=Number.isSafeInteger(flood)&&flood>0 ? Math.max(60,flood) : 60;
    await db.$executeRaw`UPDATE telegram_group_notification_messages SET voice_enrollment_due=now()+${delay}*interval '1 second',
      voice_enrollment_token=NULL WHERE id=${job.id}::uuid AND voice_enrollment_token=${token}::uuid`;
  } finally {
    const duration_ms=Date.now()-start;
    observeStage("telegram_group_voice_enrollment",outcome,duration_ms);
    Logger.debug({event:"telegram_group_voice_enrollment",duration_ms,outcome,operation_id:token},"GroupVoiceEnrollment");
  }
  return true;
}
