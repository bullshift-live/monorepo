require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("only an explicitly confirmed observation is appended once to the selected participant's notes", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false });
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0,"127.0.0.1");
    const base = await app.getUrl();
    const login = async () => {
      const account = await app.get(AuthService).authenticateIdentity({provider:"google",subject:randomUUID(),name:"Test"});
      users.push(account.user.id);
      return account;
    };
    const owner = await login(), other = await login();
    const person = (name, notes, userId = owner.user.id) => db.person.create({data:{id:randomUUID(),userId,name,notes}});
    const a = await person("Anna","Manual notes");
    const b = await person("Brian","Another note");
    const foreign = await person("Third","Different workspace",other.user.id);
    const report = async (people, observation, userId = owner.user.id) => {
      const id = randomUUID();
      await db.meeting.create({data:{id,userId,personId:people[0]?.id,title:"Proposal",type:"negotiation",
        status:"ended",goals:[{id:randomUUID(),text:"Agree on a budget",status:"open"}],
        additionalParticipants:{create:people.slice(1).map((p,i)=>({personId:p.id,position:i}))},
        report:{create:{id:randomUUID(),status:"ready",payload:{summary:"Discussed budget",commitments:[],disputed_points:[],
          goal_statuses:[],follow_up_draft:"",important_moments:[],manual_goal_updates:[],sources:[],
          ...(observation === undefined ? {} : {counterparty_behavior_observations:observation})}}}}});
      return id;
    };
    const patch = async (id, data, token=owner.access_token) => {
      const response = await fetch(base+"/api/meetings/"+id+"/report",{
        method:"PATCH",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(data),
      });
      return {status:response.status,body:await response.json()};
    };
    const notes = async p => (await db.person.findUniqueOrThrow({where:{id:p.id}})).notes;
    const save = {confirm:true,append_behavior_notes_to_person:true};
    const id = await report([a],undefined);
    assert.equal((await patch(id,save)).status,400);
    assert.equal((await patch(id,{append_behavior_notes_to_person:true})).status,400);
    assert.equal((await patch(id,{counterparty_behavior_observations:"x".repeat(2001)})).status,400);
    const observation = "Prefers a written recap.";
    assert.equal((await patch(id,{counterparty_behavior_observations:observation})).status,200);
    const confirmed = await patch(id,{confirm:true});
    assert.equal(confirmed.status,200);
    assert.equal((await patch(id,{append_behavior_notes_to_person:false})).status,400);
    assert.equal(await notes(a),"Manual notes");
    const saved = await Promise.all([patch(id,save),patch(id,save)]);
    for (const result of saved) {
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.equal(result.body.confirmed_at,confirmed.body.confirmed_at);
      assert.deepEqual(result.body.saved_behavior_notes,[{person_id:a.id,text:observation}]);
    }
    assert.equal(await notes(a),"Manual notes\n\n"+observation);
    const nextMeeting = await db.meeting.create({data:{id:randomUUID(),userId:owner.user.id,personId:a.id,title:"Next meeting",
      type:"negotiation",goals:[{id:randomUUID(),text:"Review progress",status:"open"}]}});
    const {readParticipantNotes} = require("../dist/meetings/participant-notes");
    assert.deepEqual(await readParticipantNotes(db,owner.user.id,nextMeeting.id,null),[
      {person_id:a.id,person_name:a.name,notes:"Manual notes\n\n"+observation},
    ]);
    assert.equal((await patch(id,{...save,counterparty_behavior_observations:"Different text"})).status,409);
    await db.person.update({where:{id:a.id},data:{notes:"Subsequent manual edit"}});
    assert.equal((await patch(id,save)).status,200);
    assert.equal(await notes(a),"Subsequent manual edit");

    const c = await person("Alice","Existing Alice note",other.user.id), d = await person("Dave","Existing Dave note",other.user.id);
    const group = await report([c,d],"The group favored predictable delivery",other.user.id);
    const patchGroup = data => patch(group,data,other.access_token);
    const noteC = "Alice asked for delivery dates in writing.", noteD = "Dave wants a one-page summary.";
    const saveC = {...save,behavior_person_id:c.id,counterparty_behavior_observations:noteC};
    const saveD = {...save,behavior_person_id:d.id,counterparty_behavior_observations:noteD};
    assert.equal((await patchGroup({...save,behavior_person_id:c.id})).status,400);
    assert.equal((await patchGroup({...save,counterparty_behavior_observations:noteC})).status,400);
    assert.equal((await patchGroup({...saveC,behavior_person_id:a.id})).status,400);
    assert.equal((await patchGroup({...saveC,behavior_person_id:foreign.id})).status,400);
    assert.equal((await patch(group,saveC)).status,404);
    const savedC = await patchGroup(saveC);
    assert.equal(savedC.status,200);
    const savedD = await patchGroup(saveD);
    assert.equal(savedD.status,200);
    const replay = await patchGroup(saveC);
    assert.equal(replay.status,200);
    assert.equal(replay.body.confirmed_at,savedD.body.confirmed_at);
    assert.equal(replay.body.report.counterparty_behavior_observations,noteD);
    assert.deepEqual(Object.fromEntries(replay.body.saved_behavior_notes.map(x=>[x.person_id,x.text])),{[c.id]:noteC,[d.id]:noteD});
    assert.equal((await patchGroup({...saveC,counterparty_behavior_observations:"Different"})).status,409);
    assert.equal((await patchGroup({counterparty_behavior_observations:"New draft"})).status,200);
    const delayed = await patchGroup(saveC);
    assert.equal(delayed.status,200);
    assert.equal(delayed.body.confirmed_at,null);
    assert.equal(delayed.body.report.counterparty_behavior_observations,"New draft");
    assert.equal(await notes(c),"Existing Alice note\n\n"+noteC);
    assert.equal(await notes(d),"Existing Dave note\n\n"+noteD);
    assert.equal(await notes(a),"Subsequent manual edit");
    assert.equal(await notes(foreign),"Different workspace");

    // Serialize independent report confirmations before modifying the same person.
    const first = await report([a],"One"), second = await report([a],"Two");
    const both = await Promise.all([patch(first,save),patch(second,save)]);
    assert.ok(both.every(result=>result.status===200));
    assert.deepEqual((await notes(a)).split("\n\n").sort(),["Subsequent manual edit","One","Two"].sort());

    const limit = await report([b],"Another observation");
    await db.person.update({where:{id:b.id},data:{notes:"n".repeat(9999)}});
    assert.equal((await patch(limit,save)).status,409);
    assert.equal(await notes(b),"n".repeat(9999));
    const rolledBack = await db.meetingReport.findUniqueOrThrow({where:{meetingId:limit}});
    assert.equal(rolledBack.confirmedAt,null);
    assert.deepEqual(rolledBack.behaviorSavedNotes,{});
  } finally {
    await db.appUser.deleteMany({where:{id:{in:users}}});
    await app.close();
  }
});
