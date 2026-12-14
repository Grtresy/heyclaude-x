import { Worker } from "node:worker_threads";
import type { Encode } from "./encoder";

type Job={text:string;query:boolean;signal?:AbortSignal;resolve:(vector:Float32Array)=>void;reject:(reason:Error)=>void};
const unavailable=()=>new Error("本地语义模型未就绪，已保留词法检索");
export class EmbeddingQueue {
  private waiting:Job[]=[];
  private active?:Job;
  private timer?:NodeJS.Timeout;
  private stopped=false;
  get closed(){return this.stopped;}
  private ready=false;
  private worker:Worker;
  constructor(script:string,directory:string) {
    if(process.env.ORT_DISABLE_TELEMETRY!=="1") throw unavailable();
    const w=this.worker=new Worker(script,{workerData:{directory},resourceLimits:{maxOldGenerationSizeMb:480}});
    this.timer=setTimeout(()=>this.stop(),45_000);
    w.on("error",()=>this.stop());
    w.on("exit",()=>this.stop());
    w.on("message",m=>{
      if(this.stopped)return;
      clearTimeout(this.timer);
      if(m.ready) this.ready=true;
      else if(m.unavailable || !this.active) {this.stop();return;}
      else {
        const job=this.active;
        this.active=undefined;
        if(job.signal?.aborted || !(m.vector instanceof Float32Array) || m.vector.length!==384) job.reject(unavailable());
        else job.resolve(m.vector);
      }
      this.next();
    });
  }
  readonly encode:Encode=(text,query,signal)=>new Promise((resolve,reject)=>{
    if(this.stopped || this.waiting.length>=80 || signal?.aborted) return reject(unavailable());
    this.waiting.push({text,query,signal,resolve,reject});
    this.next();
  });
  private next() {
    if(!this.ready || this.stopped || this.active)return;
    while(this.waiting.length) {
      const idx=this.waiting.findIndex(j=>j.query);
      const [job]=this.waiting.splice(Math.max(idx,0),1);
      if(job.signal?.aborted){job.reject(unavailable());continue;}
      this.active=job;
      this.timer=setTimeout(()=>this.stop(),15_000);
      this.worker.postMessage({text:job.text,query:job.query});
      return;
    }
  }
  stop() {
    if(this.stopped)return;
    this.stopped=true;
    clearTimeout(this.timer);
    this.active?.reject(unavailable());
    this.active=undefined;
    for(const job of this.waiting.splice(0)) job.reject(unavailable());
    void this.worker.terminate().catch(()=>{});
  }
}
