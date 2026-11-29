require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { test } = require("node:test");

test("Gmail connects with web consent or a Companion receipt and can disconnect independently", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  Object.assign(process.env, {
    DATABASE_URL:process.env.MCP_TEST_DATABASE_URL,
    GOOGLE_CLIENT_ID:"fixture-client", GOOGLE_CLIENT_SECRET:"fixture-secret",
    GOOGLE_REDIRECT_URI:"http://localhost:8000/api/auth/google/callback",
    GOOGLE_TOKEN_ENCRYPTION_KEY:randomBytes(32).toString("base64"),
  });
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleProviderService, GMAIL_SCOPES } = require("../dist/google/google-provider.service");
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0,"127.0.0.1");
    const base = await app.getUrl();
    for (const name of ["Owner","Other"]) {
      users.push(await app.get(AuthService).authenticateIdentity({provider:"google",subject:randomUUID(),name}));
    }
    const [owner,other] = users;
    const refreshToken = randomBytes(16).toString("hex");
    const grant = {identity:{provider:"google",subject:randomUUID(),email:"mailbox@example.test",name:"Mailbox"},refreshToken,scopes:GMAIL_SCOPES};
    t.mock.method(app.get(GoogleProviderService),"exchange",async () => grant);
    const gmail = "/api/integrations/google/gmail";
    function api(path,{method="GET",cookie,body,account=owner}={}) {
      return fetch(base+path,{method,redirect:"manual",headers:{
        Authorization:"Bearer "+account.access_token,...(cookie && {Cookie:cookie}),
        ...(body && {"Content-Type":"application/json"}),
      },...(body && {body:JSON.stringify(body)})});
    }

    const signInIdentity = await db.authIdentity.findFirstOrThrow({where:{userId:owner.user.id,provider:"google"}});
    for (const companion of [false,true]) {
      const start = await api(gmail+"/start",{method:"POST",body:{companion,choose_account:companion}});
      assert.ok(start.ok);
      const cookie = start.headers.get("set-cookie").split(";")[0];
      const flow = await start.json();
      const consent = new URL(flow.authorization_url);
      assert.equal(consent.searchParams.get("login_hint"),companion ? null : signInIdentity.subject);
      assert.equal(consent.searchParams.get("prompt"),companion ? "consent select_account" : "consent");
      const scopes = consent.searchParams.get("scope").split(" ");
      assert.ok(GMAIL_SCOPES.every(scope => scopes.includes(scope)));
      assert.ok(scopes.every(scope => !scope.includes("calendar") && !scope.includes("drive")));
      assert.equal(consent.searchParams.get("access_type"),"offline");
      const callback = "/api/auth/google/callback?code=fixture&state="+consent.searchParams.get("state");
      if (!companion) assert.equal((await api(callback)).status,401);
      const response = await api(callback,{cookie:companion ? undefined : cookie});
      assert.ok([200,302,303].includes(response.status));
      const html = await response.text();
      const result = (account,receipt) => api(companion ? gmail+"/companion-result" : "/api/auth/google/result",{
        method:"POST",cookie:companion ? undefined : cookie,account,body:{poll_token:flow.poll_token,receipt},
      });
      const receipt = companion ? html.match(/\b[A-F0-9]{4}(?:-[A-F0-9]{4}){2}\b/)?.[0] : undefined;
      if (companion) {
        assert.ok(receipt);
        assert.equal((await (await result(owner)).json()).status,"pending");
        assert.equal((await result(owner,"0000-0000-0000")).status,401);
      }
      assert.equal((await result(other,receipt)).status,401);
      const connected = await result(owner,receipt);
      assert.equal(connected.status,200);
      assert.equal((await connected.json()).status,"connected");
      assert.equal((await (await api(gmail)).json()).email,grant.identity.email);
      assert.equal((await (await api(gmail,{account:other})).json()).connected,false);
      const renewal = await (await api(gmail+"/start",{method:"POST"})).json();
      assert.equal(new URL(renewal.authorization_url).searchParams.get("login_hint"),grant.identity.subject);
      const updateKnowledge = (enabled,account=owner) => api(gmail+"/knowledge",{method:"PUT",account,body:{enabled}});
      assert.equal((await updateKnowledge(true,other)).status,404);
      assert.equal((await updateKnowledge("true")).status,400);
      assert.equal((await (await updateKnowledge(true)).json()).knowledge_enabled,true);
      assert.equal((await (await updateKnowledge(false)).json()).knowledge_enabled,false);
      const row = await db.gmailMailbox.findUniqueOrThrow({where:{userId:owner.user.id}});
      assert.notEqual(row.refreshToken,refreshToken);
      assert.equal((await api(gmail,{method:"DELETE"})).status,200);
      assert.equal(await db.gmailMailbox.count({where:{userId:owner.user.id}}),0);
      assert.ok(await db.authIdentity.findFirst({where:{userId:owner.user.id,provider:"google"}}));
    }
    const calendar = "/api/integrations/google-calendar/connect";
    const first = await (await api(calendar,{method:"POST"})).json();
    assert.equal(new URL(first.authorization_url).searchParams.get("login_hint"),signInIdentity.subject);
    const pick = await api(calendar,{method:"POST",body:{choose_account:true}});
    const cookie = pick.headers.get("set-cookie").split(";")[0];
    const flow = await pick.json();
    const params = new URL(flow.authorization_url).searchParams;
    assert.equal(params.get("login_hint"),null);
    assert.equal(params.get("prompt"),"consent select_account");
    grant.scopes = ["https://www.googleapis.com/auth/calendar.events.readonly"];
    await api("/api/auth/google/callback?code=alternate&state="+params.get("state"),{cookie});
    const result = await api("/api/auth/google/result",{method:"POST",cookie,body:{poll_token:flow.poll_token}});
    assert.equal((await result.json()).status,"connected");
    assert.equal((await db.authIdentity.findFirstOrThrow({where:{userId:owner.user.id,provider:"google"}})).subject,signInIdentity.subject);
    const upgrade = await (await api(calendar+"-write",{method:"POST"})).json();
    assert.equal(new URL(upgrade.authorization_url).searchParams.get("login_hint"),grant.identity.subject);
  } finally {
    await db.appUser.deleteMany({where:{id:{in:users.map(account=>account.user.id)}}});
    await app.close();
  }
});
