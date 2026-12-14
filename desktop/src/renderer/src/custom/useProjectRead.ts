import { useEffect,useRef } from "react";

/** Keep the in-flight result. Coalesce repeated background progress while waiting for it. */
export function useProjectRead(deps:unknown[],tick:number,delay:number,doRead:(active:()=>boolean)=>Promise<void>) {
  const update=useRef<()=>void>(undefined);
  useEffect(()=>{
    let active=true,running=false,again=false;
    async function read() {
      if(running){again=true;return;}
      running=true;
      do {
        again=false;
        await doRead(()=>active);
      } while(active && again);
      running=false;
    }
    const timer=setTimeout(()=>{update.current=()=>void read();void read();},delay);
    return ()=>{active=false;clearTimeout(timer);update.current=undefined;};
  },deps);
  useEffect(()=>{update.current?.();},[tick]);
}
