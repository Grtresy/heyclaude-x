import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,realpathSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

if(process.platform==="darwin"){
  const root=fileURLToPath(new URL("../",import.meta.url));
  const out=path.join(root,"node_modules/.cache/hcx-clone.node");
  const headers=path.resolve(path.dirname(realpathSync(process.execPath)),"../include/node");
  if(!existsSync(path.join(headers,"node_api.h")))throw Error("构建 APFS 支持需要含 Node-API 头文件的 Node.js 安装。");
  mkdirSync(path.dirname(out),{recursive:true});
  execFileSync("/usr/bin/clang",["-O2","-Wall","-Werror","-bundle","-undefined","dynamic_lookup","-mmacosx-version-min=13.0",
    "-I",headers,path.join(root,"native/attachments/clone.c"),"-o",out],{stdio:"inherit"});
}
