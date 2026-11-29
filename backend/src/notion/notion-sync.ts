import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { TokenCipher } from "../common/token-cipher";
import { exchange, NotionApi, NotionError, NotionPageTooLarge, type Credentials } from "./notion-api";
import { NotionStore, pageKey, removeDocuments, type Job } from "./notion-store";

@Injectable()
export class NotionSync implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly logger = new Logger(NotionSync.name);
  private readonly cipher = new TokenCipher("NOTION_TOKEN_ENCRYPTION_KEY");
  constructor(
    private readonly db: DatabaseService,
    private readonly store: NotionStore,
  ) {}
  onModuleInit() {
    if (process.env.NOTION_CLIENT_ID)
      this.timer = setInterval(
        () => void this.tick().catch(() => this.logger.warn("Notion sync worker unavailable")),
        5000,
      );
    this.timer?.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.db.query("DELETE FROM notion_oauth_states WHERE expires_at<=now()");
      const job = await this.store.claim();
      if (!job) return;
      const args = [job.user_id, job.lease];
      const heartbeat = setInterval(
        () =>
          void this.db
            .query(
              "UPDATE notion_connections SET due=now()+interval '2 minutes' WHERE user_id=$1::uuid AND lease=$2::uuid",
              args,
            )
            .catch(() => {}),
        30000,
      );
      try {
        const tokens = JSON.parse(this.cipher.decrypt(job.credentials)) as Credentials;
        try {
          await this.index(job, new NotionApi(tokens));
        } catch (error) {
          if (!(error instanceof NotionError && error.status === 401 && tokens.refresh_token)) throw error;
          const renewed = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
          const credentials = {
            access_token: renewed.access_token,
            refresh_token: renewed.refresh_token ?? tokens.refresh_token,
          };
          await this.store.guarded(job, async (tx) => {
            await tx.query("UPDATE notion_connections SET credentials=$2 WHERE user_id=$1::uuid", [
              job.user_id,
              this.cipher.encrypt(JSON.stringify(credentials)),
            ]);
          });
          await this.index(job, new NotionApi(credentials));
        }
        await this.db.query(
          "UPDATE notion_connections SET status='ready',lease=NULL,synced_at=now(),due=now()+interval '5 minutes' WHERE user_id=$1::uuid AND lease=$2::uuid",
          args,
        );
      } catch (error) {
        if (error instanceof NotionError && (error.status === 401 || error.code === "invalid_grant")) {
          await this.store.guarded(job, async (tx) => {
            await removeDocuments(tx, job.user_id);
            await tx.query(
              "UPDATE notion_connections SET credentials='',lease=NULL,status='reconnect',due='infinity' WHERE user_id=$1::uuid",
              [job.user_id],
            );
          });
        } else {
          const delay = error instanceof NotionError ? error.delay : 60;
          await this.db.query(
            "UPDATE notion_connections SET status='retry',lease=NULL,due=now()+$3::int*interval '1 second' WHERE user_id=$1::uuid AND lease=$2::uuid",
            [...args, delay],
          );
        }
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      this.busy = false;
    }
  }

  private async index(job: Job, api: NotionApi) {
    const rows = await this.db.query<{ origin_key: string; notion_edited_at: Date }>(
      `SELECT origin_key,notion_edited_at FROM knowledge_items
      WHERE user_id=$1::uuid AND origin_key LIKE 'notion:%'`,
      [job.user_id],
    );
    const known = new Map(rows.rows.map((row) => [row.origin_key.split(":")[2], row.notion_edited_at]));
    const visit = async (p: Awaited<ReturnType<NotionApi["page"]>>) => {
      const prior = known.get(p.id);
      known.delete(p.id);
      try {
        if (!p.removed) {
          if (prior?.getTime() !== Date.parse(p.edited)) await this.store.save(job, p, await api.text(p.id));
          return;
        }
      } catch (e) {
        if (e instanceof NotionPageTooLarge) {
          await this.store.save(job, p, null);
          return;
        }
        if (!(e instanceof NotionError && [403, 404].includes(e.status))) throw e;
      }
      await this.store.guarded(job, (tx) => removeDocuments(tx, job.user_id, pageKey(job.workspace_id, p.id)));
    };
    for await (const p of api.pages()) await visit(p);
    // Search is eventually consistent. Check omitted pages individually before deleting indexed content.
    for (const id of [...known.keys()]) {
      try {
        await visit(await api.page(id));
      } catch (e) {
        if (!(e instanceof NotionError && [403, 404].includes(e.status))) throw e;
        await this.store.guarded(job, (tx) => removeDocuments(tx, job.user_id, pageKey(job.workspace_id, id)));
      }
    }
  }
}
