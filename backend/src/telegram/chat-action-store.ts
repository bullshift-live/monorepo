import {createHash, randomUUID} from "node:crypto";
import {Prisma} from "@prisma/client";
import type {DatabaseService} from "../database/database.service";
import type {ChatActionUpdate} from "./chat-action-extraction";
import {portraitHistoryDays} from "./portrait-store";

type Grant = {
  grant_id:string; user_id:string; person_id:string; session_id:string; chat_id:string; time_zone:string|null;
};
type Message = {id:number; body:string; outgoing:boolean; sent_at:Date; is_new:boolean;reply_to_id:number|null};
type Existing = Pick<ChatActionUpdate,"kind"|"actor"|"text"|"due_date"|"status"> & {id:string};
type Evidence = {message_id:number; quote:string; actor:"owner"|"contact"; sent_at:Date};
export type ChatActionBatch = Grant & {
  after_id:number; end_id:number; token:string; messages:Message[]; existing:Existing[];
};

const scope = (grant:Grant) => Prisma.sql`m.user_id=${grant.user_id}::uuid AND m.session_id=${grant.session_id}::uuid
  AND m.chat_id=${grant.chat_id} AND m.portrait_source_verified AND m.invitation_eligible AND btrim(m.body)<>''`;
const lease = (batch:ChatActionBatch) => Prisma.sql`q.grant_id=${batch.grant_id}::uuid AND g.grant_id=q.grant_id
  AND g.person_id=${batch.person_id}::uuid AND q.token=${batch.token}::uuid AND q.due>clock_timestamp()`;

export async function claimChatActions(db:DatabaseService):Promise<ChatActionBatch|null> {
  return db.$transaction(async tx => {
    const [grant] = await tx.$queryRaw<(Grant & {since:Date; after_id:number})[]>`SELECT g.*,
      u.preferences->>'time_zone' AS time_zone,q.processed_id AS after_id,
      coalesce(q.since,greatest(telegram_portrait_month_start(),coalesce(c.portrait_since,
        c.portrait_bootstrap_at-${portraitHistoryDays()}::int * interval '24 hours'))) AS since
      FROM telegram_chat_action_cursors q JOIN telegram_portrait_grants g USING(grant_id)
      JOIN telegram_context_cursors c USING(grant_id) JOIN app_users u ON u.id=g.user_id
      WHERE q.due<=statement_timestamp() ORDER BY q.due,q.grant_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED`;
    if (!grant) return null;
    const eligible = Prisma.sql`${scope(grant)} AND m.sent_at>=${grant.since}::timestamptz`;
    const messages = await tx.$queryRaw<Message[]>`WITH targets AS (
      SELECT m.message_id AS id,m.body,m.outgoing,m.sent_at,m.action_reply_to_id AS reply_to_id,true AS is_new FROM telegram_context_messages m
        WHERE ${eligible} AND m.message_id>${grant.after_id} ORDER BY m.message_id LIMIT 32
    ), manual_boundary AS (
      SELECT min(o.after_message_id) AS last_id FROM telegram_chat_action_items a JOIN telegram_chat_action_overrides o USING(id)
      WHERE a.grant_id=${grant.grant_id}::uuid AND o.after_message_id >= (SELECT min(id) FROM targets)
    ), new_turns AS (
      SELECT targets.* FROM targets,manual_boundary WHERE last_id IS NULL OR targets.id<=last_id
    ) SELECT * FROM (
      (SELECT m.message_id AS id,m.body,m.outgoing,m.sent_at,m.action_reply_to_id AS reply_to_id,false AS is_new FROM telegram_context_messages m
        WHERE ${eligible} AND m.message_id<=${grant.after_id} ORDER BY m.message_id DESC LIMIT 16)
      UNION
      SELECT m.message_id AS id,m.body,m.outgoing,m.sent_at,m.action_reply_to_id AS reply_to_id,false AS is_new
        FROM telegram_context_messages m WHERE ${eligible} AND m.message_id<=${grant.after_id}
          AND m.message_id IN (SELECT reply_to_id FROM new_turns)
      UNION ALL
      SELECT * FROM new_turns
    ) turns ORDER BY id`;
    const end = messages.at(-1);
    if (!end?.is_new) {
      await tx.$executeRaw`UPDATE telegram_chat_action_cursors SET token=NULL,claimed_end=NULL,
        attempts=0,since=${grant.since},due=NULL WHERE grant_id=${grant.grant_id}::uuid`;
      return null;
    }
    const token = randomUUID();
    await tx.$executeRaw`UPDATE telegram_chat_action_cursors SET token=${token}::uuid,claimed_end=${end.id},
      since=${grant.since},due=clock_timestamp()+interval '2 minutes' WHERE grant_id=${grant.grant_id}::uuid`;
    // A manual closure affects later messages, including a fresh promise of
    // the same deliverable. During historical replay retain the earlier status.
    const firstNewId = messages.find(m=>m.is_new)!.id;
    const existing = await tx.$queryRaw<Existing[]>`WITH latest AS (
      SELECT a.id,v.kind,v.actor,v.text,v.due_date::text AS due_date,coalesce(o.status,v.status) AS status,v.end_id
      FROM telegram_chat_action_items a JOIN LATERAL (SELECT h.* FROM telegram_chat_action_versions h
        WHERE h.item_id=a.id ORDER BY h.end_id DESC LIMIT 1) v ON true
      LEFT JOIN telegram_chat_action_overrides o ON o.id=a.id AND o.after_message_id<${firstNewId}
        AND o.after_message_id>=coalesce(v.status_message_id,0)
      WHERE a.grant_id=${grant.grant_id}::uuid AND a.person_id=${grant.person_id}::uuid)
      SELECT id,kind,actor,text,due_date,status FROM (
        SELECT * FROM latest WHERE status='open' UNION ALL
        (SELECT * FROM latest WHERE status<>'open' ORDER BY end_id DESC,id LIMIT 32)
      ) items ORDER BY end_id,id`;
    return {...grant,token,end_id:end.id,messages,existing};
  }, {timeout:30_000});
}

export async function renewChatActions(db:DatabaseService,batch:ChatActionBatch) {
  const count = await db.$executeRaw`UPDATE telegram_chat_action_cursors q SET due=clock_timestamp()+interval '2 minutes'
    FROM telegram_portrait_grants g WHERE ${lease(batch)}`;
  return count===1;
}

export async function finishChatActions(db:DatabaseService,batch:ChatActionBatch,updates:ChatActionUpdate[]) {
  return db.$transaction(async tx => {
    const [owner] = await tx.$queryRaw<{since:Date}[]>`SELECT q.since FROM telegram_chat_action_cursors q,
      telegram_portrait_grants g WHERE ${lease(batch)} FOR UPDATE OF q`;
    if (!owner) return;
    await tx.$executeRaw`INSERT INTO telegram_chat_action_checkpoints(grant_id,end_id)
      VALUES (${batch.grant_id}::uuid,${batch.end_id})`;
    const messages = new Map(batch.messages.map(message=>[message.id,message]));
    const existing = new Map(batch.existing.map(item=>[item.id,item]));
    const used = new Set<string>();
    const newOrigins = new Map<ChatActionUpdate,string>();
    const descriptions = new Map<string,Set<string>>();
    const description = (update:ChatActionUpdate) => JSON.stringify([update.text.trim().toLowerCase(),update.due_date]);
    for (const update of updates) {
      if (update.existing_id) continue;
      // Selecting a shorter substring from an unchanged turn on replay must not
      // lose the action ID. An edit to the actual source is a different promise.
      // Keep the originating turns even when replay includes the opening and a
      // later completion in one model response instead of consecutive batches.
      const cited = update.evidence.map(ref=>messages.get(ref.message_id)).filter(m=>m!==undefined)
        .sort((a,b)=>a.id-b.id);
      const principals = update.actor==="both" ? [true,false] : [update.actor==="owner"];
      const refs = principals.map(outgoing => {
        const anchor = cited.find(m=>m.outgoing===outgoing && (update.actor==="both" || m.is_new));
        return anchor && [anchor.id,anchor.body];
      });
      const key = createHash("sha256").update(JSON.stringify([update.kind,update.actor,refs])).digest("hex");
      newOrigins.set(update,key);
      const variants = descriptions.get(key) ?? new Set<string>();
      variants.add(description(update));
      descriptions.set(key,variants);
    }
    for (const update of updates) {
      const evidence:Evidence[] = [];
      for (const ref of update.evidence) {
        const source = messages.get(ref.message_id);
        if (!source || !ref.quote.trim() || !source.body.includes(ref.quote)) break;
        evidence.push({...ref,actor:source.outgoing ? "owner" : "contact",sent_at:source.sent_at});
      }
      if (evidence.length!==update.evidence.length || !evidence.some(ref=>ref.message_id>batch.after_id)) continue;

      let id = update.existing_id;
      let status = update.status;
      let statusMessageId:number|null = null;
      const lastSource = Math.max(...evidence.map(e=>e.message_id));
      if (id) {
        const prior = existing.get(id);
        if (used.has(id) || !prior || prior.kind!==update.kind || prior.actor!==update.actor) continue;
        const [previous] = await tx.$queryRaw<{status:ChatActionUpdate["status"];status_message_id:number|null}[]>`
          SELECT status,status_message_id FROM telegram_chat_action_versions WHERE item_id=${id}::uuid ORDER BY end_id DESC LIMIT 1`;
        if (!previous) continue;
        // A deadline edit can carry the current effective status without any
        // statement that the task reopened or closed. Preserve both timelines.
        const explicit = update.status_changed ?? (status!==prior.status &&
          (status!=="open" || (prior.text===update.text && prior.due_date===update.due_date)));
        if (explicit) statusMessageId=lastSource;
        else { status=previous.status; statusMessageId=previous.status_message_id; }
      } else {
        if (status!=="open" || update.status_changed) statusMessageId=lastSource;
        let key = newOrigins.get(update)!;
        if (descriptions.get(key)!.size>1) {
          // If a turn carries multiple distinct promises, retain their identities
          // by task and date, independently of the order in the model response.
          key += ":" + createHash("sha256").update(description(update)).digest("hex");
        }
        const [item] = await tx.$queryRaw<{id:string}[]>`INSERT INTO telegram_chat_action_items(grant_id,person_id,origin_key)
          VALUES (${batch.grant_id}::uuid,${batch.person_id}::uuid,${key})
          ON CONFLICT(grant_id,person_id,origin_key) DO UPDATE SET origin_key=excluded.origin_key RETURNING id`;
        id=item.id;
        if (used.has(id)) continue;
      }
      used.add(id);
      await tx.$executeRaw`INSERT INTO telegram_chat_action_versions(grant_id,end_id,item_id,kind,actor,text,due_date,status,status_message_id,evidence)
        VALUES (${batch.grant_id}::uuid,${batch.end_id},${id}::uuid,${update.kind},${update.actor},
          ${update.text},${update.due_date}::date,${status},${statusMessageId},${JSON.stringify(evidence)}::jsonb)`;
    }
    await tx.$executeRaw`UPDATE telegram_chat_action_cursors SET processed_id=${batch.end_id},token=NULL,
      claimed_end=NULL,attempts=0,due=CASE WHEN EXISTS(SELECT 1 FROM telegram_context_messages m
        WHERE ${scope(batch)} AND m.sent_at>=${owner.since}::timestamptz AND m.message_id>${batch.end_id})
        THEN clock_timestamp() END WHERE grant_id=${batch.grant_id}::uuid`;
  }, {timeout:30_000});
}

export async function deferChatActions(db:DatabaseService,batch:ChatActionBatch) {
  await db.$executeRaw`UPDATE telegram_chat_action_cursors SET token=NULL,claimed_end=NULL,
    due=clock_timestamp()+least(1800,15*(1<<least(7,attempts))) * interval '1 second',attempts=least(10,attempts+1)
    WHERE grant_id=${batch.grant_id}::uuid AND token=${batch.token}::uuid`;
}
