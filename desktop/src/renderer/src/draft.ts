import { useCallback, useEffect, useRef, useState } from "react";
import { composerSeed } from "./Composer";

const api=window.heyclaude;
type Seed=Awaited<ReturnType<typeof composerSeed>>;
const empty:Seed={initialDraft:"",initialAttachments:[]};

/**
 * One instance per conversation or scoped start page. The server can rename a live session
 * without replacing the mounted input. Hydrate once per mount and follow the key on writes.
 */
export function useDraft(key:string,owner:string|undefined,onError:(e:unknown)=>void,enabled=true,skipRestore=false){
  const target=useRef({key,owner,onError});
  target.current={key,owner,onError};
  const [retrying,retry]=useState(0);
  const [failed,setFailed]=useState(false);
  const [seed,load]=useState<Seed|undefined>(()=>enabled&&skipRestore?empty:undefined);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const changes=useRef<{text?:string;images?:Uint8Array[]}>({});
  const flush=useCallback(async()=>{
    clearTimeout(timer.current);
    const {key,owner,onError}=target.current;
    const {text,images}=changes.current;
    if(text===undefined&&images===undefined)return;
    changes.current={};
    try {await api.writeComposerDraft(key,owner,text,images);}
    catch(error){onError(error);}
  },[]);
  const later=useCallback(()=>{clearTimeout(timer.current);timer.current=setTimeout(flush,300);},[flush]);
  const onText=useCallback((value:string)=>{changes.current.text=value;later();},[later]);
  const onImages=useCallback((value:Uint8Array[])=>{changes.current.images=value;later();},[later]);
  useEffect(()=>{
    if(!enabled){load(undefined);return;}
    let active=true;
    if(skipRestore)load(empty);
    else void api.readComposerDraft(key,owner).then(({text,images})=>active?composerSeed(text,images):undefined)
      .then(value=>{if(active)load(value);})
      .catch(error=>{if(active){setFailed(true);target.current.onError(error);}});
    const hidden=()=>{if(document.visibilityState==="hidden")void flush();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("pagehide",flush);
    window.addEventListener("beforeunload",flush);
    return ()=>{
      active=false;
      void flush();
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("pagehide",flush);
      window.removeEventListener("beforeunload",flush);
    };
  },[enabled,retrying]);
  return {onText,onImages,flush,seed,failed,retry:()=>{setFailed(false);retry(n=>n+1);}};
}
