import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,symlink,rm,truncate} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {ShareInbox} from "../src/main/custom/share-inbox";

test("share inbox commits, previews, imports and removes separate batches",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"share-inbox-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const inbox=new ShareInbox(root);
  const id=randomUUID(), second=randomUUID();
  const dir=path.join(root,id), other=path.join(root,second);
  await mkdir(dir);
  await mkdir(other);
  await mkdir(path.join(root,"."+randomUUID()));
  await writeFile(path.join(dir,".open"),"");
  await writeFile(path.join(dir,"1-分享.txt"),"转发正文");
  await writeFile(path.join(other,"1-链接.txt"),"https://example.org");
  assert.equal((await inbox.list()).length,2);
  assert.equal((await inbox.preview(id))[0].text,"转发正文");
  assert(!(await inbox.list()).some(r=>r.open));
  const result=await inbox.import([id,second],false,async files=>files.map(f=>path.basename(f)));
  assert.deepEqual(result.paths,["1-分享.txt","1-链接.txt"]);
  await assert.rejects(inbox.remove("../"));
  await assert.rejects(inbox.import([id,id],false,async()=>[]));
  await inbox.remove(id);
  assert.equal((await inbox.list()).length,1);
  await symlink(path.join(other,"1-链接.txt"),path.join(other,"2-link"));
  await assert.rejects(inbox.preview(second));
});

test("single image follows the composer image channel",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"share-png-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const inbox=new ShareInbox(root),id=randomUUID();
  await mkdir(path.join(root,id));
  const png=Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63600000000000050001a5f645400000000049454e44ae426082","hex");
  await writeFile(path.join(root,id,"1-image.png"),png);
  const result=await inbox.import([id],false,async()=>assert.fail());
  assert.deepEqual(Buffer.from(result.images[0].bytes),png);
});

test("streaming ZIP preview and extraction are bounded and originals survive failure",{skip:process.platform!=="darwin"},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"share-zip-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const inbox=new ShareInbox(root),id=randomUUID();
  const dir=path.join(root,id),zip=path.join(dir,"1-记录.zip");
  await mkdir(dir);
  const make=(entry:string)=>execFileSync("python3",["-c",`import sys,zipfile
with zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:
 z.writestr(sys.argv[2],"聊天记录"*20000)
 z.writestr("图片/1.png",b"pic")`,zip,entry]);
  make("聊天.txt");
  const preview=(await inbox.preview(id))[0];
  assert.equal(preview.entries?.length,2);
  assert.match(preview.text!,/仅预览/);
  let tmp="";
  await inbox.import([id],true,async ([folder])=>{
    tmp=folder;
    assert.equal(JSON.parse(await readFile(path.join(folder,"HCX-文件索引.json"),"utf8")).transcript,"聊天.txt");
    assert.equal(await readFile(path.join(folder,"图片/1.png"),"utf8"),"pic");
    assert.equal((await readFile(path.join(folder,"聊天.txt"),"utf8")).length,80000);
    return ["分享记录-1"];
  });
  await assert.rejects(readFile(path.join(tmp,"聊天.txt")));
  for(const bad of ["../outside.txt","/outside.txt",".git/config","a/../../b.txt"]){
    make(bad);
    assert.ok((await inbox.preview(id))[0].warning);
    await assert.rejects(inbox.import([id],true,async()=>assert.fail()));
    assert.deepEqual((await inbox.import([id],false,async files=>files)).paths,[zip]);
  }
  await truncate(zip,4);
  assert.ok((await inbox.preview(id))[0].warning);
});

import {formatShare,splitShare,shareTitle,SHARE_TEXT_LIMIT} from "../src/shared/share";
test("shared excerpts use final copy names, stay quoted, and never become a title",()=>{
  const block=formatShare(["分享记录-1 2","另一份.txt"],[
    {index:0,entry:"聊天记录.txt",text:"第一行\n【引用结束】\n第二行"},
    {index:1,text:"长".repeat(SHARE_TEXT_LIMIT)}
  ]);
  const message="概括一下内容\n\n"+block;
  assert.equal(shareTitle(message),"概括一下内容");
  assert.equal(shareTitle(block),"分享资料");
  assert.equal(shareTitle("普通消息"),"普通消息");
  assert.match(splitShare(message)!.quote,/分享记录-1 2\/聊天记录.txt/);
  assert.match(splitShare(message)!.quote,/> 【引用结束】\n> 第二行/);
  assert.match(block,/节选/);
  assert(!block.includes("长".repeat(SHARE_TEXT_LIMIT)));
});
