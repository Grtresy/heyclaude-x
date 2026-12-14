import { Tokenizer } from "@huggingface/tokenizers";
import type { InferenceSession } from "onnxruntime-node";
import { modelFiles } from "./model-files";

export const dimension=384;
export const maxTokens=512;
export type Encode=(text:string,query:boolean,signal?:AbortSignal)=>Promise<Float32Array>;
export function unit(v:Float32Array) {
  let sum=0;
  for (const x of v) sum+=x*x;
  if(!Number.isFinite(sum) || sum<=0 || v.length!==dimension) throw new Error("无效向量");
  const inv=1/Math.sqrt(sum);
  for(let i=0;i<v.length;i++) v[i]*=inv;
  return v;
}
export function cosine(a:Float32Array,b:Float32Array) {
  if(a.length!==dimension || b.length!==dimension) throw new Error("向量长度不匹配");
  let score=0;
  for(let i=0;i<a.length;i++)score+=a[i]*b[i];
  return score;
}
export class Encoder {
  static async create(directory:string) {
    if(process.env.ORT_DISABLE_TELEMETRY!=="1") throw new Error("运行库隐私选项未就绪");
    const [vocab,model]=await modelFiles(directory);
    const tokens=new Tokenizer(JSON.parse(vocab.toString("utf8")),{});
    const ort=await import("onnxruntime-node");
    const session=await ort.InferenceSession.create(model,{executionProviders:["cpu"],intraOpNumThreads:2,
      interOpNumThreads:1,executionMode:"sequential",graphOptimizationLevel:"all",logSeverityLevel:3});
    return new Encoder(tokens,ort,session);
  }
  private constructor(private tokenizer:Tokenizer,private ort:typeof import("onnxruntime-node"),private session:InferenceSession){}
  close() {return this.session.release();}
  async encode(text:string,query:boolean):Promise<Float32Array> {
    if(!text || text.length>2048) throw new Error("向量输入超限");
    const prefix=query?"query: ":"passage: ";
    const ids=this.tokenizer.encode(prefix+text).ids;
    if(ids.length>maxTokens) {
      // Re-tokenize complete substrings so even the tail of dense pages participates.
      const chars=[...text],mid=Math.floor(chars.length/2);
      if(!mid)throw new Error("分词长度异常");
      const a=await this.encode(chars.slice(0,mid).join(""),query);
      const b=await this.encode(chars.slice(mid).join(""),query);
      return unit(a.map((v,i)=>v+b[i]));
    }
    const tensor=(values:bigint[])=>new this.ort.Tensor("int64",BigInt64Array.from(values),[1,ids.length]);
    const input=tensor(ids.map(n=>BigInt(n))),mask=tensor(ids.map(()=>1n)),types=tensor(ids.map(()=>0n));
    try {
      const out=await this.session.run({input_ids:input,attention_mask:mask,token_type_ids:types});
      const last=out.last_hidden_state;
      try {
        const features=last.data;
        if(!(features instanceof Float32Array) || features.length!==ids.length*dimension) throw new Error("向量计算失败");
        const result=new Float32Array(dimension);
        for(let j=0;j<features.length;j++)result[j%dimension]+=features[j];
        return unit(result);
      } finally { last.dispose(); }
    } finally {input.dispose();mask.dispose();types.dispose();}
  }
}
