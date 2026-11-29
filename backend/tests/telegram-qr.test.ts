import assert from "node:assert/strict";
import { test } from "node:test";
import { Api } from "teleproto";
import { exportQr } from "../src/telegram/qr-login";

test("exports a local Telegram login URL with its provider expiry", async () => {
  const result = new Api.auth.LoginToken({ token: Buffer.from([251,255]), expires: 200 });
  const client = { invoke: async (request: unknown) => {
    assert.ok(request instanceof Api.auth.ExportLoginToken);
    return result;
  }};
  assert.deepEqual(await exportQr(client as never, 123, "fixture"), {
    status: "pending", url: "tg://login?token=-_8", expires_at: 200000,
  });
});

test("imports a migrated token on the indicated DC and preserves two-step verification", async () => {
  const token = Buffer.from("fixture");
  const calls: string[] = [];
  const client = {
    async invoke(request: unknown) {
      if (request instanceof Api.auth.ExportLoginToken) return new Api.auth.LoginTokenMigrateTo({dcId: 4, token});
      assert.ok(request instanceof Api.auth.ImportLoginToken);
      assert.deepEqual(request.token, token);
      calls.push("import");
      throw Object.assign(new Error("2FA"), {errorMessage: "SESSION_PASSWORD_NEEDED"});
    },
    async _switchDC(dc: number) { calls.push("dc" + dc); },
  };
  assert.deepEqual(await exportQr(client as never, 123, "fixture"), {status:"password_required"});
  assert.deepEqual(calls, ["dc4", "import"]);
});
