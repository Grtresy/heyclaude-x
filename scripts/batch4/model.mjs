// Optional offline benchmark, independent of the application and its model directory.
import {setTimeout as delay} from "node:timers/promises";
import {createHash} from "node:crypto";
import {mkdir,open,rename} from "node:fs/promises";
import path from "node:path";

const ranker=process.argv[3]==="--ranker";
const repository=ranker?"Xenova/bge-reranker-base":"mlx-community/Qwen3-4B-Instruct-2507-4bit";
const revision=ranker?"280bcc27a84e0b898c251e06fddb25171bd9b101":"50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b";
const manifest=ranker?[
  ["tokenizer.json",17098079,"48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c"],
  ["model_quantized.onnx",279301077,"dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244"],
]:[
  ["config.json",938,"ce8b8eccd1cdf6d8a30767f58e8ff858dd15eab5"],
  ["generation_config.json",238,"432531a002c181a19de338313d2375e9d7494d7e"],
  ["model.safetensors.index.json",63964,"4741a210f9920c2949ca73bbb2a7ce9583e7fd83"],
  ["tokenizer_config.json",5440,"474bbcd82077828bdec32b8dbc1826cdff2a792a"],
  ["special_tokens_map.json",613,"ac23c0aaa2434523c494330aeb79c58395378103"],
  ["tokenizer.json",11422654,"aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"],
  ["model.safetensors",2263022417,"2a73c6c248601ab904e035548abd8e6abb65ea27dcb5f342fb0a8910eb44173f"],
];
const directory=process.argv[2];
if(!directory||process.argv.length!==(ranker?4:3))throw Error("Supply a new disposable directory and optionally --ranker.");
await mkdir(directory,{mode:0o700});
for(const [name,size,hash] of manifest){
  const target=path.join(directory,name);
  const handle=await open(target+".part","wx",0o600);
  const digest=createHash(hash.length===64?"sha256":"sha1");
  if(hash.length===40)digest.update("blob "+size+"\0");
  let bytes=0;
  async function download(){
    let url=new URL("https://huggingface.co/"+repository+"/resolve/"+revision+"/"+(name.endsWith(".onnx")?"onnx/":"")+name);
    for(let i=0;i<6;i++){
      if(url.protocol!=="https:"||!/(^|\.)(huggingface\.co|hf\.co)$/.test(url.hostname)||url.username||url.password)
        throw Error("Unexpected source");
      const res=await fetch(url,{redirect:"manual",signal:AbortSignal.timeout(1_800_000),
        headers:{"accept-encoding":"identity",...(bytes?{Range:"bytes="+bytes+"-"}:{})}});
      if(res.status>=300&&res.status<400&&res.headers.has("location")){
        await res.body?.cancel();
        url=new URL(res.headers.get("location"),url);
        continue;
      }
      if(!res.ok||!res.body)throw Error("Download failed "+res.status);
      if(bytes&&(res.status!==206||!res.headers.get("content-range")?.startsWith("bytes "+bytes+"-"))){
        await res.body.cancel(); throw Error("Cannot resume transfer");
      }
      for await(const chunk of res.body){
        bytes+=chunk.byteLength;
        if(bytes>size)throw Error("Unexpected size");
        digest.update(chunk);
        await handle.writeFile(chunk);
      }
      break;
    }
  }
  try{
    for(let attempt=0;attempt<10&&bytes<size;attempt++){
      try{await download();}
      catch{
        if(attempt===9)throw Error("Could not download "+name);
        console.warn("Retry",name,bytes);
        await delay(Math.min(12_000,1_000*(attempt+1)));
      }
    }
    if(bytes!==size||digest.digest("hex")!==hash)throw Error("Verification failed for "+name);
  }finally{await handle.close();}
  await rename(target+".part",target);
  console.log("Verified",name,size);
}
