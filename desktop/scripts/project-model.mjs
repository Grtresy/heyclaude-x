// Optional. No application settings, access tokens or project paths are read.
import { createHash } from "node:crypto";
import { mkdir,writeFile } from "node:fs/promises";
import path from "node:path";
import { projectModel } from "../src/shared/project-model.ts";
const dir=process.argv[2];
if (!dir || process.argv.length!==3) throw Error("请指定新的空目录名称，例如 node desktop/scripts/project-model.mjs ./e5-offline");
await mkdir(dir,{mode:0o700});
for(const file of projectModel.files) {
  let url=new URL("https://huggingface.co/"+projectModel.repository+"/resolve/"+projectModel.revision+"/"+file.remote);
  const signal=AbortSignal.timeout(300_000);
  const hash=createHash("sha256");
  let size=0;
  const chunks=[];
  for(let i=0;i<6;i++) {
    if(url.protocol!=="https:" || !/(^|\.)(huggingface\.co|hf\.co)$/.test(url.hostname) || url.username || url.password) throw Error("非预期下载站点");
    const response=await fetch(url,{signal,redirect:"manual"});
    if(response.status>=300 && response.status<400 && response.headers.has("location")) {
      await response.body?.cancel();
      url=new URL(response.headers.get("location"),url);
      continue;
    }
    if(!response.ok || !response.body) throw Error("下载失败 "+response.status);
    for await(const chunk of response.body) {
      size+=chunk.byteLength;
      if(size>file.maximum) throw Error("超过预设体积");
      hash.update(chunk);
      chunks.push(chunk);
    }
    break;
  }
  if(hash.digest("hex")!==file.hash) throw Error("校验失败 "+file.name);
  await writeFile(path.join(dir,file.name),Buffer.concat(chunks),{flag:"wx",mode:0o600});
  console.log("Verified",file.name,size,file.hash);
}
