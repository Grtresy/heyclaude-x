// macOS arm64. Run after building desktop. No install, real signing identity, live profile or external API.
import {execFileSync,spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import {packageApp} from "../scripts/package-app.mjs";

assert.equal(process.platform+"-"+process.arch,"darwin-arm64");
const root=realpathSync(mkdtempSync(path.join(tmpdir(),"hc-fork-")));
try {
  const product=await packageApp({out:path.join(root,"test bundle"),skipBuild:true,env:{}});
  const {app}=product;
  assert.equal(product.identity,"ad-hoc");
  assert.equal(product.release,0);
  assert.equal(product.updateSource,false);
  const plist=path.join(app,"Contents/Info.plist");
  execFileSync("/usr/bin/plutil",["-replace","CFBundleIdentifier","-string","local.hc.forklab",plist]);
  execFileSync("/usr/bin/codesign",["--force","--sign","-","--entitlements","packaging/entitlements.plist",app]);
  execFileSync("/usr/bin/codesign",["--verify","--deep","--strict",app]);
  const home=path.join(root,"home");
  mkdirSync(home);
  const env={HOME:home,PATH:process.env.PATH,SHELL:"/bin/sh",LANG:process.env.LANG,TMPDIR:tmpdir(),
    HC_TEST_BUNDLE:app,HC_E5_DIR:process.env.HC_E5_DIR,ORT_DISABLE_TELEMETRY:"1"};
  const suites=["state-startup.smoke","packaged-chat.e2e","attachments.e2e","project-index.e2e"];
  if(env.HC_E5_DIR)suites.push("project-semantic.e2e");
  else console.log("SKIP: supply preverified local weights via HC_E5_DIR to exercise the native model");
  for(const script of suites) {
    console.log("Running",script);
    const result=spawnSync(process.execPath,["--import","tsx","test/"+script+".ts",...(script==="state-startup.smoke"?[app]:[])],
      {env,stdio:"inherit",timeout:150_000});
    if(result.status!==0){
      console.error("Failed",script,result.status,result.signal);
      process.exitCode=1;
      if(script==="state-startup.smoke")break;
    }
  }
} finally {
  rmSync(root,{recursive:true,force:true});
}
