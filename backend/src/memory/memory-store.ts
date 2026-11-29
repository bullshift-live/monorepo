import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import type { StoredTurn, Thread } from "./memory.types";

@Injectable()
export class MemoryStore {
  constructor(private readonly db: DatabaseService) {}

  async list(owner: string, person: string | null) {
    const result = await this.db.query<Thread>(
      `SELECT id, person_id, title, updated_at FROM memory_threads t
       WHERE user_id=$1::uuid AND ($2::uuid IS NULL OR person_id=$2::uuid)
         AND EXISTS (SELECT 1 FROM memory_turns WHERE thread_id=t.id)
       ORDER BY updated_at DESC,id`, [owner, person]);
    return result.rows;
  }

  async thread(owner: string, id: string) {
    const {rows} = await this.db.query<Thread>(
      "SELECT id, person_id, title, updated_at FROM memory_threads WHERE id=$1::uuid AND user_id=$2::uuid", [id, owner]);
    if (!rows.length) throw new NotFoundException("Memory thread not found");
    return rows[0];
  }

  async turns(owner: string, id: string, limit?: number) {
    const {rows} = await this.db.query<StoredTurn>(
      `SELECT request_id AS id, question, claims, evidence_refs AS refs, incomplete, unavailable_sources
       FROM memory_turns JOIN memory_threads t ON t.id=thread_id
       WHERE t.user_id=$1::uuid AND t.id=$2::uuid ORDER BY seq DESC LIMIT $3::int`, [owner,id,limit ?? null]);
    return rows.reverse();
  }

  async reserve(owner: string, id: string, person: string | null, request: string, question: string) {
    return this.db.transaction(async tx => {
      if (person) {
        const {rowCount} = await tx.query("SELECT 1 FROM people WHERE id=$1::uuid AND user_id=$2::uuid FOR KEY SHARE", [person,owner]);
        if (!rowCount) throw new NotFoundException("Contact not found");
      }
      await tx.query(`INSERT INTO memory_threads(id,user_id,person_id,title) VALUES($1::uuid,$2::uuid,$3::uuid,$4)
        ON CONFLICT (id) DO NOTHING`, [id,owner,person,question.slice(0,110)]);
      const {rows} = await tx.query<{person_id:string|null; busy:boolean}>(`SELECT person_id, lease_until>now() AS busy
        FROM memory_threads WHERE id=$1::uuid AND user_id=$2::uuid FOR UPDATE`, [id,owner]);
      if (!rows.length || rows[0].person_id !== person) throw new NotFoundException("Memory thread not found");
      const existing = await tx.query<{question:string}>(
        "SELECT question FROM memory_turns WHERE thread_id=$1::uuid AND request_id=$2::uuid", [id,request]);
      if (existing.rows.length) {
        if (existing.rows[0].question !== question) throw new ConflictException("Request already used for a different question");
        return null;
      }
      if (rows[0].busy) throw new ConflictException("Another answer is being prepared");
      const lease = randomUUID();
      await tx.query("UPDATE memory_threads SET lease=$2::uuid, lease_until=now()+interval '3 minutes' WHERE id=$1::uuid", [id,lease]);
      return lease;
    });
  }

  async finish(owner: string, id: string, lease: string, turn: StoredTurn) {
    await this.db.transaction(async tx => {
      const {rowCount} = await tx.query(`UPDATE memory_threads SET lease=NULL,lease_until=NULL,updated_at=now(),
        title=CASE WHEN EXISTS (SELECT 1 FROM memory_turns WHERE thread_id=$1::uuid) THEN title ELSE $4 END
        WHERE id=$1::uuid AND user_id=$2::uuid AND lease=$3::uuid`, [id,owner,lease,turn.question.slice(0,110)]);
      if (!rowCount) throw new ConflictException("Memory request expired. Retry the question");
      await tx.query(`INSERT INTO memory_turns(thread_id,request_id,question,claims,evidence_refs,incomplete,unavailable_sources)
        VALUES ($1::uuid,$2::uuid,$3,$4::jsonb,$5::jsonb,$6,$7::jsonb)`,
        [id,turn.id,turn.question,JSON.stringify(turn.claims),JSON.stringify(turn.refs),turn.incomplete,JSON.stringify(turn.unavailable_sources)]);
    });
  }

  async release(owner: string, id: string, lease: string) {
    await this.db.query("UPDATE memory_threads SET lease=NULL,lease_until=NULL WHERE id=$1::uuid AND user_id=$2::uuid AND lease=$3::uuid",
      [id,owner,lease]);
  }
}
