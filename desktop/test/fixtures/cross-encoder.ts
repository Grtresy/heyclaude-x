// Research-only comparator. Never loads in the desktop process or in normal tests.
import {readFileSync} from "node:fs";
import path from "node:path";
import {Tokenizer} from "@huggingface/tokenizers";
import type {InferenceSession} from "onnxruntime-node";
import {sha} from "../../src/main/custom/memory/paths";
import {exactKeys} from "../../src/main/custom/memory/lexical";
import type {Match} from "../../src/shared/projects";

export const rankerSha="dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244";
export class CrossEncoder {
  static async create(directory:string) {
    if(process.env.ORT_DISABLE_TELEMETRY!=="1")throw new Error("Set offline runtime options before loading the lab.");
    const data=readFileSync(path.join(directory,"model_quantized.onnx"));
    const vocab=readFileSync(path.join(directory,"tokenizer.json"));
    if(sha(data)!==rankerSha||sha(vocab)!=="48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c")
      throw new Error("Ranker checksum mismatch");
    const tokenizer=new Tokenizer(JSON.parse(vocab.toString()),{});
    const ort=await import("onnxruntime-node");
    const session=await ort.InferenceSession.create(data,{executionProviders:["cpu"],intraOpNumThreads:2,
      interOpNumThreads:1,executionMode:"sequential",graphOptimizationLevel:"all",logSeverityLevel:3});
    return new CrossEncoder(tokenizer,ort,session);
  }
  private constructor(private tokenizer:Tokenizer,private ort:typeof import("onnxruntime-node"),private session:InferenceSession){}
  close(){return this.session.release();}
  private async run(rows:number[][]) {
    const n=Math.max(...rows.map(r=>r.length));
    const ids=new BigInt64Array(rows.length*n).fill(1n);
    const mask=new BigInt64Array(rows.length*n);
    rows.forEach((row,i)=>{for(let j=0;j<row.length;j++){ids[n*i+j]=BigInt(row[j]);mask[n*i+j]=1n;}});
    const tensor=(a:BigInt64Array)=>new this.ort.Tensor("int64",a,[rows.length,n]);
    const input_ids=tensor(ids),attention_mask=tensor(mask);
    try {
      const {logits}=await this.session.run({input_ids,attention_mask});
      try {
        if(!(logits.data instanceof Float32Array)||logits.data.length!==rows.length||!logits.data.every(Number.isFinite))
          throw new Error("Invalid scores");
        return [...logits.data];
      } finally {logits.dispose();}
    } finally {input_ids.dispose();attention_mask.dispose();}
  }
  async rank(query:string,matches:Match[],cutoff=12) {
    if(!query.trim()||[...query.trim()].length<=2||exactKeys(query).length||matches.length<2)return matches;
    const top=matches.slice(0,cutoff);
    const tokenizer=this.tokenizer;
    const tokens=(s:string,limit:number)=>tokenizer.encode(s,{add_special_tokens:false}).ids.slice(0,limit);
    const q=tokens(query,64);
    const pairs=top.map((m,i)=>{
      const content=[m.source.name.split("/").at(-1),m.heading,m.text].filter(Boolean).join("\n");
      const ids=[0,...q,2,2,...tokens(content,188-q.length),2];
      return {i,ids};
    }).sort((a,b)=>a.ids.length-b.ids.length);
    const scores=Array.from({length:top.length},()=>0);
    for(let i=0;i<pairs.length;i+=4){
      const batch=pairs.slice(i,i+4),logits=await this.run(batch.map(r=>r.ids));
      batch.forEach(({i},j)=>scores[i]=logits[j]);
    }
    return top.map((row,i)=>({row,score:scores[i]})).sort((a,b)=>b.score-a.score).map(r=>r.row).concat(matches.slice(cutoff));
  }
}
