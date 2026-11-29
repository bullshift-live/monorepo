require("reflect-metadata");
const assert = require("node:assert/strict");
const { request } = require("node:http");
const { test } = require("node:test");
const { Module, BadRequestException } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const { AuthService } = require("../dist/auth/auth.service");
const { RateLimitService } = require("../dist/common/rate-limit.service");
const { KnowledgeImportController } = require("../dist/knowledge/knowledge-import.controller");
const { KnowledgeImportService } = require("../dist/knowledge/knowledge-import.service");
const { KnowledgeGbrainService } = require("../dist/knowledge/knowledge-gbrain.service");
const { KnowledgeDocumentSlots, KnowledgeUploadInterceptor } = require("../dist/knowledge/knowledge-upload.interceptor");

test("multipart and Drive imports share process and account capacity until completion", { timeout: 15000 }, async () => {
  let signalCheck;
  const limiter = new RateLimitService();
  let driveCalls = 0;
  let driveStarted;
  let finishDrive;
  const started = new Promise(resolve => { driveStarted = resolve; });
  const completion = new Promise(resolve => { finishDrive = resolve; });
  const testModule = class {};
  Module({ controllers: [KnowledgeImportController], providers: [
    KnowledgeDocumentSlots, KnowledgeUploadInterceptor,
    { provide: AuthService, useValue: { resolve: async userId => ({ userId }) } },
    { provide: KnowledgeGbrainService, useValue: {} },
    { provide: KnowledgeImportService, useValue: { document(_, file) {
      if (!file?.buffer.length) throw new BadRequestException("Choose a nonempty file");
      return { received: file.buffer.length };
    }, async drive() {
      driveCalls++;
      driveStarted();
      if (driveCalls === 1) await completion;
      return { imported: true };
    } } },
    { provide: RateLimitService, useValue: { check(...args) { signalCheck?.(); limiter.check(...args); } } },
  ] })(testModule);
  const app = await NestFactory.create(testModule, { logger: false, abortOnError: false });
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl() + "/api/knowledge/upload";
  const pending = [];
  const start = async user => {
    const checked = new Promise(resolve => { signalCheck = resolve; });
    const req = request(url, { method: "POST", headers: { authorization: user, "content-type": "multipart/form-data; boundary=test" } });
    const result = new Promise(resolve => {
      req.on("error", () => resolve(0));
      req.on("response", res => { res.resume(); resolve(res.statusCode); });
    });
    pending.push(req);
    req.write('--test\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n');
    await checked;
    signalCheck = undefined;
    return { req, result };
  };
  try {
    const drive = user => fetch(url.replace(/upload$/, "drive"), {method:"POST",
      headers:{authorization:user, "Content-Type":"application/json"}, body:"{}"});
    const driveResponse = drive("mixed");
    await started;
    const mixed = await start("mixed");
    const third = await start("mixed");
    third.req.end("ok\r\n--test--\r\n");
    assert.equal(await third.result, 429);
    const other = await start("other"), fourth = await start("fourth");
    assert.equal((await drive("fifth")).status, 503);
    assert.equal(driveCalls, 1);
    finishDrive();
    assert.equal((await driveResponse).status, 201);
    for (const upload of [mixed, other, fourth]) {
      upload.req.end("ok\r\n--test--\r\n");
      assert.equal(await upload.result, 201);
    }
    const a = await start("a"), second = await start("a");
    assert.equal(await (await start("a")).result, 429);
    const b = await start("b"), c = await start("c");
    assert.equal(await (await start("d")).result, 503);
    second.req.destroy();
    await second.result;
    b.req.end("incomplete");
    assert.equal(await b.result, 400);
    a.req.end("ok\r\n--test--\r\n");
    assert.equal(await a.result, 201);
    c.req.end("\r\n--test--\r\n");
    assert.equal(await c.result, 400);
    const oversize = await start("d");
    oversize.req.end(Buffer.concat([Buffer.alloc(20 * 1024 * 1024 + 2, 32), Buffer.from("\r\n--test--\r\n")]));
    assert.equal(await oversize.result, 413);
    for (const account of ["a", "a", "d", "d"]) {
      const upload = await start(account);
      upload.req.end("ok\r\n--test--\r\n");
      assert.equal(await upload.result, 201);
    }
    for (let i = 0; i < 15; i++) {
      const upload = await start("frequent");
      upload.req.end("ok\r\n--test--\r\n");
      assert.equal(await upload.result, 201);
    }
    assert.equal(await (await start("frequent")).result, 429);
  } finally {
    finishDrive();
    for (const req of pending) req.destroy();
    await app.close();
  }
});
