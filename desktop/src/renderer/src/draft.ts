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
  const cycling=useRef<boolean|"fresh">(false);
  const [options,setOptions]=useState<import("../../shared/types").DraftOptions>();
  const [memoryOff,setMemoryOff]=useState(false);
  const writer=useRef<string|undefined>(undefined);
  const [seed,load]=useState<Seed|undefined>(()=>enabled&&skipRestore?empty:undefined);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const changes=useRef<{text?:string;images?:Uint8Array[]}>({});
  const inflight=useRef<{patch:typeof changes.current;result:Promise<boolean>}|undefined>(undefined);
  const flush=useCallback(async()=>{
    clearTimeout(timer.current);
    const {key,owner,onError}=target.current;
    const patch=changes.current;
    const {text,images}=patch;
    if(text===undefined&&images===undefined)return true;
    if(inflight.current?.patch===patch)return inflight.current.result;
    // Each newer IPC contains every still-unconfirmed field. A failed picture must
    // survive a newer text-only edit, without rolling back a more recent clear.
    const request=writer.current ? api.writeComposerDraft(key,owner,text,images,writer.current)
      : api.writeComposerDraft(key,owner,text,images);
    const write=request.then(()=>{
      if(changes.current===patch)changes.current={};
      return true;
    },error=>{
      if(inflight.current?.patch===patch)onError(error);
      return false;
    }).finally(()=>{if(inflight.current?.patch===patch)inflight.current=undefined;});
    inflight.current={patch,result:write};
    return write;
  },[]);
  const later=useCallback(()=>{clearTimeout(timer.current);timer.current=setTimeout(flush,300);},[flush]);
  const onText=useCallback((value:string)=>{changes.current={...changes.current,text:value};later();},[later]);
  const onImages=useCallback((value:Uint8Array[])=>{changes.current={...changes.current,images:value};later();},[later]);
  useEffect(()=>{
    if(!enabled){load(undefined);return;}
    let active=true;
    const release=(token?:string)=>{
      if(token)void api.writeComposerDraft(key,owner,undefined,undefined,token).catch(()=>{});
    };
    if(skipRestore)load(empty);
    else void api.readComposerDraft(key,owner,cycling.current,restore,true).then(({text,images,additional,recovered,options,memoryOff:off,writer:token})=>{
      if(!active){release(token);return;}
      writer.current=token;
      cycling.current=false;
      showOthers(!!additional);
      setOptions(options);
      setMemoryOff(!!off);
      return composerSeed(text,images).then(value=>{
        if(!active)return;
        setFailed(false);
        load(value);
        if(recovered)target.current.onError(Error("已取回一份草稿，请先核对原会话再发送。"));
      });
    }).catch(error=>{
      if(active){cycling.current=false;setFailed(true);target.current.onError(error);}
    });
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
  const change=async(mode:true|"fresh")=>{
    if(!await flush()||changes.current.text!==undefined||changes.current.images!==undefined||cycling.current)return;
    cycling.current=mode;
    setFailed(false);
    load(undefined);showOthers(false);
    retry(n=>n+1);
  };
  return {onText,onImages,flush,seed,failed,additional,memoryOff,options,showWaiting:()=>showOthers(true),cycle:()=>change(true),fresh:()=>change("fresh"),retry:()=>{setFailed(false);retry(n=>n+1);}};
}
