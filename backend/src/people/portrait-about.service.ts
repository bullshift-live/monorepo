import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import type { TelegramPortrait } from "./telegram-portrait";

type Status = "pending" | "ready" | "insufficient" | "unavailable";

@Injectable()
export class PortraitAboutService {
  constructor(private readonly db: DatabaseService, private readonly llm: OpenRouterService) {}

  async get(userId: string, personId: string, portrait: TelegramPortrait): Promise<{ about: string; about_status: Status }> {
    if (portrait.summary) return { about: portrait.summary, about_status: "ready" };
    const { rows } = await this.db.query<{ retrying: boolean }>(`
      SELECT c.portrait_monthly_attempts>0 AS retrying
      FROM telegram_portrait_grants g JOIN telegram_context_cursors c USING(grant_id)
      WHERE g.user_id=$1::uuid AND g.person_id=$2::uuid AND c.portrait_monthly_due IS NOT NULL
        AND (c.portrait_snapshot IS NULL OR c.portrait_valid_until<=statement_timestamp())
      ORDER BY retrying LIMIT 1`, [userId, personId]);
    if (!rows.length) return { about: "", about_status: "insufficient" };
    const enabled = process.env.TELEGRAM_PORTRAIT_ENABLED !== "false" && this.llm.isConfigured();
    return { about: "", about_status: enabled && !rows[0].retrying ? "pending" : "unavailable" };
  }
}
