require("reflect-metadata");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test} = require("node:test");

test("authenticated Memory chat reopens cited turns and rechecks contact and remote evidence", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.OPENROUTER_API_KEY = "";
  const {NestFactory} = require("@nestjs/core");
  const {AppModule} = require("../dist/app.module");
  const {DatabaseService} = require("../dist/database/database.service");
  const {AuthService} = require("../dist/auth/auth.service");
  const {OpenRouterService} = require("../dist/llm/openrouter.service");
  const {McpService} = require("../dist/mcp/mcp.service");

  const app = await NestFactory.create(AppModule, {logger:false, abortOnError:false});
  const db = app.get(DatabaseService);
  const auth = app.get(AuthService);
  const accounts = [];
  t.after(async () => {
    try { await db.appUser.deleteMany({where:{id:{in:accounts}}}); }
    finally { await app.close(); }
  });
  await app.listen(0,"127.0.0.1");
  const endpoint = (await app.getUrl()) + "/api/memory/threads";
  const login = subject => auth.authenticateIdentity({provider:"telegram", subject, name:"Memory user"});
  const identity = randomUUID(), a = await login(identity), b = await login(randomUUID());
  accounts.push(a.user.id,b.user.id);
  const alpha = "SSO delivery is June 12 per the signed scope.";
  const foreign = "SSO private project VIOLET is July 17.";
  const unrelated = "SSO private project MARIGOLD is August 18.";
  const createPerson = (userId,notes) => db.person.create({data:{id:randomUUID(),userId,name:"Morgan",notes}});
  const contact = await createPerson(a.user.id,alpha);
  const other = await createPerson(b.user.id,foreign);
  await createPerson(a.user.id,unrelated);
  const modelCalls = [];
  let malformedCitation = false;
  let preferLocal = false;
  let clarify = false;
  t.mock.method(app.get(OpenRouterService),"completeJson", async (_prompt, json, options) => {
    const input = JSON.parse(json);
    modelCalls.push({name: options.schemaName, input});
    if (options.schemaName === "memory_query") {
      const contact = input.question.match(/Morgan|Marcel/u)?.[0] ?? "";
      const query = input.question.includes("ORBIT") ? "ORBIT" : "SSO";
      return {intent:input.question==="Когда это будет?" ? "clarify" : contact ? "contact_profile" : "workspace",contact,variants:[],focus:"overview",local:query,external:query};
    }
    assert.equal(options.schemaName,"memory_answer");
    if (malformedCitation) return {mode:"answer",claims:[{text:"Invalid reference",citations:[input.evidence.length + 1]}]};
    if (clarify) return {mode:"clarify",claims:[{text:"Do you mean the scope or the rollout?",citations:input.evidence.map(e=>e.number)}]};
    const best = input.evidence.find(e=>preferLocal ? e.kind==="contact_note" : e.kind==="gbrain") ?? input.evidence[0];
    return {mode:"answer",claims:[{text:best.quote,citations:[best.number]}]};
  });
  async function http(login, suffix, body) {
    const res = await fetch(endpoint + suffix, {method:body ? "POST" : "GET",
      headers:{Authorization:"Bearer " + login.access_token,"Content-Type":"application/json"},
      body:JSON.stringify(body)});
    return {status:res.status, body:await res.json()};
  }
  const thread = "/" + randomUUID();
  const turns = thread + "/turns";
  const body = (question,person_id) => ({question,person_id,request_id:randomUUID(),language:"en"});
  const unscoped = "/" + randomUUID();
  const missing = (await http(a,unscoped+"/turns",body("Когда это будет?",null))).body.turns[0];
  assert.equal(missing.claims[0].kind,"clarification");
  assert.deepEqual(missing.sources,[]);
  assert.deepEqual(modelCalls.map(call=>call.name),["memory_query"]);
  assert.deepEqual((await http(a,unscoped)).body.turns[0],missing);
  const first = body("What did we agree on SSO?",contact.id);
  const firstResponse = await http(a,turns,first);
  assert.equal(firstResponse.status,201);
  const [turn] = firstResponse.body.turns;
  assert.equal(turn.status,"answered");
  assert.equal(turn.incomplete,false);
  const [source] = turn.sources;
  assert.equal(source.quote,alpha);
  assert.equal(source.kind,"contact_note");
  assert.equal(source.href,"/people/"+contact.id);
  assert.deepEqual(turn.claims,[{text:alpha,citations:[source.id]}]);
  assert.doesNotMatch(JSON.stringify(modelCalls),/VIOLET|MARIGOLD/);

  assert.deepEqual((await http(a,turns,first)).body.turns,[turn]);
  assert.deepEqual(modelCalls.map(call=>call.name),["memory_query","memory_query","memory_answer"]);
  assert.equal((await http(a,turns,{...first,question:"Different question"})).status,409);
  assert.equal((await http(b,thread)).status,404);
  assert.equal((await http(b,turns,body("SSO",other.id))).status,404);
  assert.equal((await http(b,"/"+randomUUID()+"/turns",body("SSO",contact.id))).status,404);
  assert.deepEqual((await http(b,"?person_id="+contact.id)).body.threads,[]);
  assert.equal((await http({access_token:"invalid"},thread)).status,401);

  const companion = await login(identity);
  assert.deepEqual((await http(companion,thread)).body.turns,[turn]);
  assert.equal((await http(companion,"?person_id="+contact.id)).body.threads[0].id,thread.slice(1));
  assert.ok((await http(companion,"")).body.threads.some(item=>item.id===thread.slice(1)));
  const follow = await http(companion,turns,body("When is delivery?",contact.id));
  assert.equal(follow.body.turns.length,2);
  assert.deepEqual(follow.body.turns[1].claims[0].citations,[source.id]);
  const followRequest = modelCalls.filter(c=>c.name==="memory_query").at(-1);
  assert.ok(JSON.stringify(followRequest.input).includes(first.question));
  assert.doesNotMatch(JSON.stringify(modelCalls),/VIOLET|MARIGOLD/);
  await db.person.update({where:{id:contact.id},data:{notes:"Revised SSO agreement"}});
  const replay = await http(a,thread);
  assert.deepEqual(replay.body.turns.map(t=>[t.status,t.sources,t.claims]),[
    ["withheld",[],[]],["withheld",[],[]],
  ]);
  assert.ok(!JSON.stringify(replay.body).includes(alpha));

  const unknown = (await http(a,"/"+randomUUID()+"/turns",body("Who is Marcel?",null))).body.turns[0];
  assert.equal(unknown.claims[0].kind,"clarification");
  assert.deepEqual(unknown.sources,[]);
  const peopleThread = "/" + randomUUID();
  const candidates = (await http(a,peopleThread+"/turns",body("Who is Morgan?",null))).body.turns[0];
  assert.equal(candidates.claims[0].kind,"clarification");
  assert.equal(candidates.sources.length,2);
  assert.ok(candidates.sources.every(s=>s.kind==="contact"));
  const choice = candidates.sources.findIndex(s=>s.href==="/people/"+contact.id)+1;
  const chosen = (await http(companion,peopleThread+"/turns",body(String(choice),null))).body.turns[1];
  assert.deepEqual(chosen.claims.map(c=>c.text),["Revised SSO agreement"]);
  assert.ok(chosen.sources.every(s=>s.href==="/people/"+contact.id));
  const afterChange = modelCalls.length;
  const retryBody = body("Which SSO agreement?",contact.id);
  malformedCitation = true;
  assert.equal((await http(a,turns,retryBody)).status,503);
  assert.equal((await http(a,thread)).body.turns.length,2);
  malformedCitation = false;
  const retry = await http(companion,turns,retryBody);
  assert.equal(retry.body.turns.length,3);
  assert.equal(retry.body.turns[2].status,"answered");
  assert.ok(!JSON.stringify(modelCalls.slice(afterChange)).includes(alpha));

  const connection = await db.mcpConnection.create({data:{id:randomUUID(),userId:a.user.id,
    name:"Memory library",serverUrl:"https://memory.example.test/mcp",status:"connected"}});
  const remoteId = "agreements/rollout", remoteQuote = "The signed rollout covers ORBIT.";
  const mcp = app.get(McpService);
  const externalQueries = [];
  t.mock.method(mcp,"searchLibraryPages",async (owner,id,query) => {
    assert.equal(owner,a.user.id);
    assert.equal(id,connection.id);
    externalQueries.push(query);
    return {hosted:true,result:{structuredContent:{results:[{id:remoteId,title:"Search snippet"}]}}};
  });
  t.mock.method(mcp,"fetchLibraryPage",async (owner,id,page) => {
    assert.equal(owner,a.user.id);
    assert.equal(page,remoteId);
    const active = await db.mcpConnection.findFirst({where:{id,userId:owner,status:"connected"}});
    if (!active) throw Error("Connection unavailable");
    return {structuredContent:{id:remoteId,title:"Signed rollout",text:remoteQuote,url:"https://memory.example.test/rollout"}};
  });
  const wide = "/" + randomUUID(), question = "What covers ORBIT?";
  const remote = await http(a,wide+"/turns",body(question,null));
  const [remoteTurn] = remote.body.turns;
  assert.equal(remoteTurn.status,"answered");
  assert.equal(remoteTurn.incomplete,false);
  assert.equal(remoteTurn.sources[0].kind,"gbrain");
  assert.equal(remoteTurn.sources[0].quote,remoteQuote);
  assert.deepEqual(remoteTurn.claims[0].citations,[remoteTurn.sources[0].id]);
  assert.deepEqual(externalQueries,["ORBIT"]);
  const ambiguous = "/" + randomUUID();
  clarify = true;
  const clarification = (await http(a,ambiguous+"/turns",body("What about the SSO project?",null))).body.turns[0];
  assert.equal(clarification.claims[0].kind,"clarification");
  assert.deepEqual((await http(companion,ambiguous)).body.turns[0],clarification);
  clarify = false;
  const selection = await http(companion,ambiguous+"/turns",body("The rollout",null));
  assert.equal(selection.body.turns[1].sources[0].kind,"gbrain");
  assert.ok(modelCalls.at(-1).input.conversation.some(t=>t.claims.some(c=>c.kind==="clarification")));
  preferLocal = true;
  const localThread = "/" + randomUUID();
  const localAnswer = (await http(a,localThread+"/turns",body("Which SSO agreement?",null))).body.turns[0];
  assert.equal(localAnswer.status,"answered");
  assert.equal(localAnswer.sources[0].kind,"contact_note");
  assert.ok(modelCalls.at(-1).input.evidence.every(e=>e.kind==="contact_note"));
  assert.equal(modelCalls.at(-1).input.standalone_search_query,undefined);
  await db.mcpConnection.update({where:{id:connection.id},data:{status:"reauthorization_required"}});
  assert.deepEqual((await http(companion,localThread)).body.turns[0],localAnswer);
  const revoked = (await http(companion,wide)).body.turns[0];
  assert.deepEqual([revoked.status,revoked.claims,revoked.sources],["withheld",[],[]]);
  const partial = (await http(a,"/"+randomUUID()+"/turns",body(question,null))).body.turns[0];
  assert.deepEqual([partial.status,partial.incomplete],["no_evidence",true]);
});
