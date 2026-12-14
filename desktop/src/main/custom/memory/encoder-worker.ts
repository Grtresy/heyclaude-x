import { parentPort,workerData } from "node:worker_threads";
import { Encoder } from "./encoder";

// The caller serializes work. Never post untrusted text, exceptions or the file path back to a diagnostic log.
const port=parentPort!;
void Encoder.create(workerData.directory).then(model=>{
  port.on("message",({text,query}:{text:string;query:boolean})=>{
    void model.encode(text,query).then(vector=>port.postMessage({vector}),()=>port.postMessage({failed:true}));
  });
  port.postMessage({ready:true});
},()=>port.postMessage({unavailable:true}));
