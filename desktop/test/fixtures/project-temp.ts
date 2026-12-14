import {homedir,tmpdir} from "node:os";
import {hiddenPart} from "../../src/main/custom/memory/paths";

/** Only a scratch parent. Each test still allocates and removes its own random directory. */
export function projectTemp(temp=tmpdir(),platform=process.platform,runner=process.env.RUNNER_TEMP,
  cwd=process.cwd(),home=homedir()){
  if(platform!=="linux")return temp;
  for(const root of [temp,runner,cwd,home,"/home"]) {
    if(!root?.startsWith("/") || /^\/(?:etc|usr|bin|sbin|dev|proc|sys|run|boot|opt|var|root)(?:\/|$)/.test(root))continue;
    if(root.split("/").filter(Boolean).some(hiddenPart))continue;
    return root;
  }
  throw new Error("Set TMPDIR to an eligible test directory");
}
