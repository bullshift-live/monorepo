import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import type { Response } from "express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { AppConfigService } from "../config/app-config.service";
import { TokenCipher } from "../common/token-cipher";
import { oauthPage } from "../common/oauth-page";
import { DatabaseService } from "../database/database.service";
import { notionConfig, exchange } from "./notion-api";
import { invalidateBriefs, removeDocuments } from "./notion-store";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const invalid = () => new BadRequestException("Notion authorization expired or invalid");
@Controller("api/integrations/notion")
export class NotionController {
  private readonly cipher = new TokenCipher("NOTION_TOKEN_ENCRYPTION_KEY");
  constructor(private readonly db: DatabaseService, private readonly config: AppConfigService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  async status(@Req() req: PrincipalRequest) {
    let configured = true;
    try {
      notionConfig();
      this.cipher.assertConfigured();
    } catch {
      configured = false;
    }
    const [row] = (
      await this.db.query<{ workspace_name: string; status: string; synced_at: Date | null }>(
        "SELECT workspace_name,status,synced_at FROM notion_connections WHERE user_id=$1::uuid",
        [req.auth.userId],
      )
    ).rows;
    const awaiting = await this.db.query(
      "SELECT user_id FROM notion_oauth_states WHERE user_id=$1::uuid AND sealed_grant IS NOT NULL AND expires_at>now()",
      [req.auth.userId],
    );
    return {
      configured,
      awaiting_confirmation: !!awaiting.rowCount,
      connected: !!row && row.status !== "reconnect",
      ...row,
    };
  }

  @Post("start")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  async start(@Req() req: PrincipalRequest) {
    const { clientId, redirect } = notionConfig();
    this.cipher.assertConfigured();
    const state = randomBytes(32).toString("base64url");
    await this.db.query(
      `INSERT INTO notion_oauth_states(user_id,state_hash,expires_at) VALUES ($1::uuid,$2,now()+interval '10 minutes')
      ON CONFLICT(user_id) DO UPDATE SET state_hash=excluded.state_hash,expires_at=excluded.expires_at,claimed=false,sealed_grant=NULL,completion_hash=NULL`,
      [req.auth.userId, hash(state)],
    );
    const url = new URL("https://api.notion.com/v1/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      owner: "user",
      state,
    }).toString();
    return { authorization_url: url.href };
  }

  @Get("callback")
  @Header("Cache-Control", "no-store")
  async callback(
    @Query("state") state: string,
    @Query("code") code: string,
    @Query("error") error: string,
    @Res() res: Response,
  ) {
    res.setHeader("Referrer-Policy", "no-referrer");
    if (typeof state !== "string" || !/^[\w-]{43}$/.test(state)) throw invalid();
    const grant = await this.db.query(
      "UPDATE notion_oauth_states SET claimed=true WHERE state_hash=$1 AND NOT claimed AND expires_at>now() RETURNING user_id",
      [hash(state)],
    );
    if (!grant.rowCount) throw invalid();
    if (error || !code || typeof code !== "string")
      return res.type("html").send(oauthPage("Notion", "<p>Authorization cancelled. Return to Bullshift.</p>"));
    const result = await exchange({ grant_type: "authorization_code", code, redirect_uri: notionConfig().redirect });
    if (!/^[\da-f-]{36}$/i.test(result.workspace_id)) throw invalid();
    const confirmation = randomBytes(8).toString("hex").toUpperCase();
    const saved = await this.db.query(
      "UPDATE notion_oauth_states SET completion_hash=$2,sealed_grant=$3 WHERE state_hash=$1 AND expires_at>now() RETURNING user_id",
      [hash(state), hash(confirmation), this.cipher.encrypt(JSON.stringify(result))],
    );
    if (!saved.rowCount) throw invalid();
    // A host may allow arbitrary API origins for development. OAuth receipts are
    // sent only to explicitly configured workspace origins, never to a wildcard.
    const origins = this.config.corsOrigins.filter((value) => {
      try {
        const url = new URL(value);
        return ["https:", "http:"].includes(url.protocol) && url.origin === value;
      } catch { return false; }
    });
    const script = `if(window.opener){for(const origin of ${JSON.stringify(origins)}){window.opener.postMessage({type:"bullshift.notion.confirm",state:"${state}",code:"${confirmation}"},origin);}}`;
    const digest = createHash("sha256").update(script).digest("base64");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'sha256-${digest}'; frame-ancestors 'none'; base-uri 'none'`);
    return res
      .type("html")
      .send(
        oauthPage(
          "Notion",
          `<h1>Finish connecting Notion</h1><p>Enter this code in your own Bullshift workspace to share your selected pages.</p><strong>${confirmation}</strong><script>${script}</script>`,
        ),
      );
  }

  @Post("complete")
  @UseGuards(AuthGuard)
  async complete(@Req() req: PrincipalRequest, @Body("code") input: unknown) {
    if (typeof input !== "string" || !/^[a-f\d]{16}$/i.test(input.trim())) throw invalid();
    const user = req.auth.userId;
    await this.db.transaction(async (tx) => {
      const [row] = (
        await tx.query<{ sealed_grant: string }>(
          `DELETE FROM notion_oauth_states WHERE user_id=$1::uuid AND completion_hash=$2
        AND expires_at>now() RETURNING sealed_grant`,
          [user, hash(input.trim().toUpperCase())],
        )
      ).rows;
      if (!row) throw invalid();
      const data = JSON.parse(this.cipher.decrypt(row.sealed_grant));
      const [old] = (
        await tx.query<{ workspace_id: string }>(
          "SELECT workspace_id FROM notion_connections WHERE user_id=$1::uuid FOR UPDATE",
          [user],
        )
      ).rows;
      if (old?.workspace_id === data.workspace_id) {
        // Preserve meeting selections but withhold the old content until the new grant is checked.
        await invalidateBriefs(tx, user);
        await tx.query(
          "DELETE FROM knowledge_passages p USING knowledge_items k WHERE p.item_id=k.id AND k.user_id=$1::uuid AND k.origin_key LIKE 'notion:%'",
          [user],
        );
        await tx.query(
          "UPDATE knowledge_items SET status='processing',notion_edited_at=NULL,content_digest=NULL WHERE user_id=$1::uuid AND origin_key LIKE 'notion:%'",
          [user],
        );
      } else if (old) await removeDocuments(tx, user);
      await tx.query(
        `INSERT INTO notion_connections(user_id,workspace_id,workspace_name,credentials) VALUES ($1::uuid,$2::uuid,$3,$4)
        ON CONFLICT(user_id) DO UPDATE SET workspace_id=excluded.workspace_id,workspace_name=excluded.workspace_name,
        credentials=excluded.credentials,lease=NULL,due=now(),synced_at=NULL,status='pending'`,
        [user, data.workspace_id, data.workspace_name || "Notion", row.sealed_grant],
      );
    });
    return { connected: true };
  }

  @Delete()
  @UseGuards(AuthGuard)
  async disconnect(@Req() req: PrincipalRequest) {
    const user = req.auth.userId;
    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM notion_oauth_states WHERE user_id=$1::uuid", [user]);
      await tx.query("DELETE FROM notion_connections WHERE user_id=$1::uuid", [user]);
      await removeDocuments(tx, user);
    });
    return { connected: false };
  }
}
