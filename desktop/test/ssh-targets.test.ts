import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {SshTargets} from "../src/main/custom/ssh-targets";
import {connectionScope} from "../src/main/session-connection";
import {storedConnection} from "../src/main/connection-settings";
import {readSshConfig} from "../src/main/remote/ssh-config";
import {PrivateHistory} from "../src/main/custom/memory/history";
import {ConversationEvidence} from "../src/main/custom/memory/delivery";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {mobileMeta} from "../src/main/custom/memory/mobile";
import {sha} from "../src/main/custom/memory/paths";
import {draftScope,type SavedSession,type SessionMeta,type SshConnection} from "../src/shared/types";
import {turnLab} from "./fixtures/turn-lab";

const a:SshConnection={id:"A",name:"模拟连接",kind:"ssh",host:"work",isolation:"container",authMode:"claude-login",
  apiBaseUrl:"",nativeAuto:false,stripBetas:false,hasApiKey:false,hasToken:false};
const b={...a,host:"other",id:"B"};
const original="Host work\n HostName alpha.invalid\n User tester\n Port 2222\n";
const userText="乙城过夜是因为次日早会";
for(const [key,before,after] of [["HostName","alpha.invalid","beta.invalid"],["User","tester","visitor"],["Port","2222","3333"]]){
  test("editing "+key+" invalidates old access, pending tool calls, history, drafts and the saved session",async t=>{
    const x=turnLab(t);
    const home=x.userData,dir=join(home,".ssh"),config=join(dir,"config");
    mkdirSync(dir);
    writeFileSync(config,"Include hosts-*\nHost other\n HostName other.invalid\n");
    const change=(s:string)=>writeFileSync(join(dir,"hosts-lab"),s);
    change(original);
    const events:string[][]=[];
    const targets=new SshTargets(()=>[a,b],ids=>{
      events.push(ids);
      for(const id of ids)x.catalog.revoke(undefined,id);
    },()=>readSshConfig(config,home));
    await targets.refresh();
    const current=()=>targets.bind(a);
    const profile=current(),other=targets.bind(b);
    assert.equal(targets.label(profile),"work → tester@alpha.invalid:2222");
    assert(!JSON.stringify(storedConnection(profile)).includes(profile.sshTarget!));
    const identity=()=>sha(connectionScope(current()));
    x.profiles.set("A",connectionScope(profile));
    const auth=x.catalog.allow(x.scope.id,"A","full")!;
    const grantB=x.catalog.allow(x.scope.id,"B","excerpts")!;
    assert.equal(auth.destination,identity());
    const db={catalog:x.catalog,...x.db},book=new Knowledge(db),bank=new PrivateHistory("A",home);
    book.saveSettings(book.revision,{enabled:true,history:true,extract:false,background:false,preferences:{}});
    const meta:SessionMeta={id:randomUUID(),connectionId:"A",conversationKey:randomUUID(),surface:"chat",projectId:x.scope.id,
      memoryIdentity:identity(),sshTarget:profile.sshTarget,title:"测试",model:"test",createdAt:1,updatedAt:1,workspace:x.root};
    const saved={meta,items:[],resume:{secret:"fixture",sessionId:meta.id,serverUrl:"mock"}} as SavedSession;
    targets.verifySaved(profile,saved);
    assert(!("sshTarget" in mobileMeta(meta)));
    mkdirSync(bank.dir,{recursive:true});
    writeFileSync(join(bank.dir,meta.id+".json"),JSON.stringify({meta,items:[
      {id:randomUUID(),kind:"user",text:userText,at:1,memorySource:true,delivery:"delivered"},
      {id:randomUUID(),kind:"assistant",text:"记下了",at:2},{id:randomUUID(),kind:"turn",subtype:"success",at:3},
    ]}));
    await bank.include({owner:"A",identity:identity(),project:x.scope.id},meta.id,meta.conversationKey!,async()=>true);
    x.file("纪要.txt","第三站为丙城，当日返回乙城过夜。");
    await x.index.scan();
    const request=()=>{
      const dest=identity();
      const memory=new ConversationEvidence({db,book,bank:()=>bank,current:()=>identity()===dest});
      return memory.begin({meta:{...meta,id:randomUUID(),memoryIdentity:dest,conversationKey:randomUUID()},
        id:randomUUID(),text:"乙城过夜",read:true,valid:()=>true});
    };
    const old=request()!;
    const payload=(await old.prepare())!;
    assert(payload.projectReadGrant);
    assert(payload.contextV1.items.some(row=>row.kind==="file"));
    assert(payload.contextV1.items.some(row=>row.kind==="user"&&row.excerpt.includes(userText)));
    old.received();
    change(original.replace(before,after));
    await targets.refresh();
    x.profiles.set("A",connectionScope(current()));
    assert.deepEqual(events,[["A"]]);
    assert.notEqual(identity(),meta.memoryIdentity);
    assert.notEqual(draftScope(profile),draftScope(current()));
    assert.throws(()=>targets.verify(profile),/目标/);
    assert.throws(()=>targets.verifySaved(current(),saved),/目标/);
    assert(!targets.needsReview(current(),saved));
    assert(x.catalog.valid(grantB)&&!x.catalog.valid(auth));
    assert.equal(other.sshTarget,targets.bind(b).sshTarget);
    assert(!old.valid);
    assert((await old.call(old.grant!,"a","project_list_sources",{},new AbortController().signal)).isError);
    old.end();
    const denied=await request()?.prepare();
    assert(!denied?.projectReadGrant&&!denied?.contextV1.items.length);
    // Even a fresh grant for the same local project cannot bring A's private history to the new SSH user.
    x.catalog.allow(x.scope.id,"A","full");
    const fresh=(await request()!.prepare())!;
    assert(fresh.projectReadGrant&&fresh.contextV1.items.some(r=>r.kind==="file"));
    assert(!JSON.stringify(fresh).includes("早会")&&!fresh.contextV1.items.some(r=>r.kind==="user"));
    change(original);
    await targets.refresh();
    x.profiles.set("A",connectionScope(current()));
    assert.equal(identity(),meta.memoryIdentity);
    assert(!x.catalog.valid(auth)&&!x.catalog.access(x.scope.id,"A"));
  });
}

test("overrides win and a slow earlier parse cannot publish old values after the following read",async()=>{
  const profile={...a,host:"pinned@work:3333"};
  const changes:string[][]=[];
  let open!:()=>void,reads=0;
  const gate=new Promise<void>(resolve=>{open=resolve;});
  const config=(host:string,account="user")=>[{key:"host",args:["work"]},{key:"user",args:[account]},
    {key:"port",args:["4444"]},{key:"hostname",args:[host]}];
  const targets=new SshTargets(()=>[profile],ids=>changes.push(ids),async()=>{
    if(++reads===2)await gate;
    return config(reads>=3?"new.invalid":"old.invalid",String(reads));
  });
  await targets.refresh();
  const before=targets.bind(profile);
  assert.equal(targets.label(before),"pinned@work:3333 → pinned@old.invalid:3333");
  const slow=targets.refresh(),next=targets.refresh();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,2);
  open();
  await Promise.all([slow,next]);
  assert.deepEqual(changes,[["A"]]);
  assert.equal(targets.label(targets.bind({...profile,sshTarget:before.sshTarget})),"pinned@work:3333 → pinned@new.invalid:3333");
  assert.throws(()=>targets.verify(before),/变化/);
  assert.throws(()=>targets.verify(targets.bind(profile),'["pinned","old.invalid",3333]'),/变化/);
  const direct={...a,kind:"direct" as const,serverUrl:"ws://127.0.0.1:1234"};
  assert.equal(targets.bind(direct),direct);
});

test("older SSH credentials cannot be used before explicit confirmation, by another transcript or another target",async()=>{
  let host="old.invalid";
  const targets=new SshTargets(()=>[a],()=>{},async()=>[{key:"hostname",args:[host]}]);
  await targets.refresh();
  const p=targets.bind(a);
  const legacy:SavedSession={meta:{id:"one",title:"旧记录",model:"test",createdAt:1,updatedAt:1,workspace:"sample"},items:[],
    resume:{sessionId:"one",serverUrl:"ssh:A:work:config",secret:"fake"}};
  const projectFork={...legacy,meta:{...legacy.meta,projectId:randomUUID()}};
  assert(!targets.needsReview(p,projectFork));
  assert.throws(()=>targets.approveLegacy(p,projectFork));
  assert(targets.needsReview(p,legacy));
  assert.throws(()=>targets.verifySaved(p,legacy));
  targets.approveLegacy(p,legacy);
  targets.verifySaved(p,legacy);
  assert.throws(()=>targets.verifySaved(p,projectFork));
  assert.throws(()=>targets.verifySaved(p,{...legacy,resume:{...legacy.resume!,secret:"changed"}}));
  assert.throws(()=>targets.verifySaved(p,{...legacy,meta:{...legacy.meta,sshTarget:"old"}}));
  host="new.invalid";
  await targets.refresh();
  assert.throws(()=>targets.verifySaved(targets.bind(a),legacy));
  assert.throws(()=>targets.approveLegacy(p,legacy));
});

test("the SSH manager refuses a stale host before starting even its first fake master",async t=>{
  const x=turnLab(t);
  const {RemoteManager}=await import("../src/main/remote");
  const {fileURLToPath}=await import("node:url");
  const {existsSync}=await import("node:fs");
  const file=join(x.base,"ssh-events");
  const dataDir=mkdtempSync("/tmp/hc-test-route-");
  const manager=new RemoteManager({dataDir,bundleDir:x.root,
    sshBinary:fileURLToPath(new URL("./fixtures/fake-ssh.mjs",import.meta.url)),
    sshEnv:{PATH:process.env.PATH,HOME:x.userData,FAKE_SSH_LOG:file},
    hostKey:async()=>"other"});
  t.after(async()=>{await manager.dispose();rmSync(dataDir,{recursive:true,force:true});});
  await assert.rejects(manager.connectWithAuth(a,"prior"),/SSH 目标已变化/);
  assert(!existsSync(file));
});
