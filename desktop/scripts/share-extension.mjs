import {execFileSync} from "node:child_process";
import {mkdirSync, writeFileSync, copyFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const source=fileURLToPath(new URL("../native/share/",import.meta.url));
export function signShare(bundle,identity){
  execFileSync("/usr/bin/codesign",["--force","--sign",identity,"--timestamp=none","--entitlements",path.join(source,"entitlements.plist"),bundle]);
}
export function buildShare(contents,identity,trial,version,build){
  const bundle=path.join(contents,"PlugIns/HCXShare.appex");
  const dir=path.join(bundle,"Contents");
  mkdirSync(path.join(dir,"MacOS"),{recursive:true});
  mkdirSync(path.join(dir,"Resources"),{recursive:true});
  copyFileSync(path.join(source,"../../packaging/icon.icns"),path.join(dir,"Resources/icon.icns"));
  const types=["public.file-url","public.url","public.plain-text","public.image","public.data"];
  const condition=types.map(t=>'ANY $a.registeredTypeIdentifiers UTI-CONFORMS-TO "'+t+'"').join(" OR ");
  const rule='SUBQUERY(extensionItems, $i, $i.attachments.@count > 0 AND SUBQUERY($i.attachments, $a, '+condition+').@count == $i.attachments.@count).@count == extensionItems.@count';
  const info={
    CFBundleIdentifier:"local.heyclaude.x.share"+(trial?".trial":""),
    CFBundleDisplayName:trial?"heyClaude X 试用":"heyClaude X", CFBundleIconFile:"icon.icns",
    CFBundleExecutable:"HCXShare",CFBundleName:"HCXShare",CFBundlePackageType:"XPC!",
    CFBundleShortVersionString:version,CFBundleVersion:String(build),LSMinimumSystemVersion:"13.0",
    NSExtension:{NSExtensionPointIdentifier:"com.apple.share-services",NSExtensionPrincipalClass:"HCXShareController",
      NSExtensionAttributes:{NSExtensionActivationRule:rule}},
  };
  const plist=path.join(dir,"Info.plist");
  writeFileSync(plist,JSON.stringify(info));
  execFileSync("/usr/bin/plutil",["-convert","xml1",plist]);
  execFileSync("/usr/bin/swiftc",["-target","arm64-apple-macos13.0","-O","-application-extension","-parse-as-library",
    "-Xlinker","-e","-Xlinker","_NSExtensionMain",path.join(source,"Share.swift"),"-o",path.join(dir,"MacOS/HCXShare")],{stdio:"inherit"});
  signShare(bundle,identity);
}
