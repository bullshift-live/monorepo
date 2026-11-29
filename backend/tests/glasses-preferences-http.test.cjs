require("reflect-metadata");
const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("glasses and web share the master switch while filters stay account-scoped", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0,"127.0.0.1");
    for (const name of ["Owner","Other"]) {
      users.push(await app.get(AuthService).authenticateIdentity({provider:"google",subject:randomUUID(),name}));
    }
    const [owner,other] = users;
    const token = "dev_" + randomBytes(32).toString("base64url");
    await db.device.create({data:{
      id:randomUUID(), userId:owner.user.id, name:"G2", expiresAt:new Date(Date.now()+60000),
      tokenHash:createHash("sha256").update(token).digest("hex"),
    }});
    const url = (await app.getUrl()) + "/api/glasses/notification-preferences";
    function request(auth,patch) {
      return fetch(url,{
        method:patch ? "PATCH" : "GET",
        headers:{"Content-Type":"application/json",...(auth && {Authorization:"Bearer "+auth})},
        ...(patch && {body:JSON.stringify(patch)}),
      });
    }
    assert.equal((await request()).status,401);
    assert.equal((await request(token,{enabled:false})).status,200);
    assert.equal((await (await request(owner.access_token)).json()).enabled,false);
    assert.equal((await (await request(other.access_token)).json()).enabled,true);
    assert.equal((await request(token,{telegramChatIds:[]})).status,403);
    assert.equal((await request(owner.access_token,{telegramChatIds:["ungranted"]})).status,400);
    const updates = await Promise.all([
      request(owner.access_token,{enabled:true}),
      request(owner.access_token,{telegramEnabled:false,telegramChatIds:[]}),
      request(owner.access_token,{gmailFilter:"all"}),
    ]);
    assert.ok(updates.every(response => response.ok));
    assert.deepEqual(await (await request(token)).json(), {
      enabled:true,telegramEnabled:false,telegramChatIds:[],gmailEnabled:true,gmailFilter:"all",gmailLabelIds:[],
    });
  } finally {
    await db.appUser.deleteMany({where:{id:{in:users.map(account => account.user.id)}}});
    await app.close();
  }
});
