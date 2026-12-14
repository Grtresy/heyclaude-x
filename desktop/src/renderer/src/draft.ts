import { useCallback, useEffect, useRef, useState } from "react";
import { composerSeed } from "./Composer";

const api=window.heyclaude;
type Seed=Awaited<ReturnType<typeof composerSeed>>;
const empty:Seed={initialDraft:"",initialAttachments:[]};

/**
 * One instance per conversation or scoped start page. The server can rename a live session
 * without replacing the mounted input. Hydrate once per mount and follow the key on writes.
 */
export function useDraft(key:string,owner:string|undefined,onError:(e:unknown)=>void,enabled=true,skipRestore=false,restore?:string){
  const target=useRef({key,owner,onError});
  target.current={key,owner,onError};
  const [retrying,retry]=useState(0);
  const [failed,setFailed]=useState(false);
  const [additional,showOthers]=useState(false);
  const cycling=useRef(false);
  const writer=useRef<string|undefined>(undefined);
  const [seed,load]=useState<Seed|undefined>(()=>enabled&&skipRestore?empty:undefined);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const changes=useRef<{text?:string;images?:Uint8Array[]}>({});
  const inflight=useRef<Promise<boolean>|undefined>(undefined);
  const flush=useCallback(async()=>{
    clearTimeout(timer.current);
    const {key,owner,onError}=target.current;
    const {text,images}=changes.current;
    if(text===undefined&&images===undefined)return inflight.current??true;
    changes.current={};
    const request=writer.current ? api.writeComposerDraft(key,owner,text,images,writer.current)
      : api.writeComposerDraft(key,owner,text,images);
    const write=request.then(()=>true,error=>{
      if(inflight.current===write)changes.current={text,images,...changes.current};
      onError(error);
      return false;
    });
    inflight.current=write;
    return write;
  },[]);
  const later=useCallback(()=>{clearTimeout(timer.current);timer.current=setTimeout(flush,300);},[flush]);
  const onText=useCallback((value:string)=>{changes.current.text=value;later();},[later]);
  const onImages=useCallback((value:Uint8Array[])=>{changes.current.images=value;later();},[later]);
  useEffect(()=>{
    if(!enabled){load(undefined);return;}
    let active=true;
    const release=(token?:string)=>{
      if(token)void api.writeComposerDraft(key,owner,undefined,undefined,token).catch(()=>{});
    };
    if(skipRestore)load(empty);
    else void api.readComposerDraft(key,owner,cycling.current,restore,true).then(({text,images,additional,recovered,writer:token})=>{
      if(!active){release(token);return;}
      writer.current=token;
      cycling.current=false;
      showOthers(!!additional);
      if(recovered)target.current.onError(Error("已取回一份草稿，请先核对原会话再发送。"));
      return composerSeed(text,images);
    })
      .then(value=>{if(active)load(value);})
      .catch(error=>{if(active){setFailed(true);target.current.onError(error);}});
    const unsubscribe=api.onEvent?.(e=>{if(e.type==="draft_waiting"&&e.session===target.current.key&&e.owner===owner)showOthers(true);});
    const hidden=()=>{if(document.visibilityState==="hidden")void flush();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("pagehide",flush);
    window.addEventListener("beforeunload",flush);
    return ()=>{
      active=false;
      unsubscribe?.();
      const token=writer.current;
      void flush().finally(()=>release(token));
      writer.current=undefined;
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("pagehide",flush);
      window.removeEventListener("beforeunload",flush);
    };
  },[enabled,retrying]);
  const cycle=async()=>{
    if(!await flush()||changes.current.text!==undefined||changes.current.images!==undefined||cycling.current)return;
    cycling.current=true;
    load(undefined);showOthers(false);
    retry(n=>n+1);
  };
  return {onText,onImages,flush,seed,failed,additional,cycle,retry:()=>{setFailed(false);retry(n=>n+1);}};
}
