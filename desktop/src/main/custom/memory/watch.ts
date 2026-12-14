import {watch,type FSWatcher} from "node:fs";
import path from "node:path";
import {allowed,trackedSource,type Scope} from "./paths";
import type {ProjectIndex} from "./project-index";

type Listen=(root:string,notify:(event:string,name:string|null)=>void)=>FSWatcher;
const native:Listen=(root,notify)=>watch(root,{recursive:true},notify);

/** File events can be coalesced or lost. Invalidate immediately and always keep one periodic reconciliation. */
export class ProjectWatch {
  private listener?:FSWatcher;
  private timer?:NodeJS.Timeout;
  private refresh?:NodeJS.Timeout;
  private stopped=false;

  constructor(
    scope:Scope,
    private index:Pick<ProjectIndex,"invalidate"|"scanning">,
    private changed:()=>void,
    private scan:()=>void,
    listen:Listen=native,
  ){
    try {
      const listener=this.listener=listen(scope.root,(event,name)=>{
        if(this.stopped)return;
        const rel=name?name.split(path.sep).join("/"):undefined;
        if(rel&&!allowed(scope,rel))return;
        try {
          // A known directory can invalidate a whole subtree regardless of its name.
          const affected=this.index.invalidate(rel);
          if(!affected&&rel&&event==="change"&&!trackedSource(rel))return;
        } catch {this.index.invalidate();}
        this.schedule();
      });
      listener.on("error",()=>{
        if(this.stopped||this.listener!==listener)return;
        this.listener=undefined;
        listener.close();
        this.poll();
        this.index.invalidate();
        this.schedule();
      });
    } catch {this.listener=undefined;}
    this.poll();
  }

  private poll(){
    clearInterval(this.refresh);
    this.refresh=setInterval(()=>{
      if(!this.stopped&&!this.timer&&!this.index.scanning)this.scan();
    },this.listener?120_000:15_000);
  }

  private schedule(){
    if(this.timer||this.stopped)return;
    this.changed();
    const check=()=>{
      if(this.stopped)return;
      // If unrelated work is still scanning, queue a follow-up instead of restarting it.
      if(this.index.scanning){this.timer=setTimeout(check,200);return;}
      this.timer=undefined;
      this.scan();
    };
    this.timer=setTimeout(check,200);
  }

  close(){
    this.stopped=true;
    this.listener?.close();
    clearTimeout(this.timer);
    clearInterval(this.refresh);
  }
}
