/** Only this pinned pair may enter the offline encoder. Never load model code or a tokenizer from a project. */
export const projectModel={
  name:"multilingual-e5-small",
  repository:"Xenova/multilingual-e5-small",
  revision:"761b726dd34fb83930e26aab4e9ac3899aa1fa78",
  files:[
    {name:"tokenizer.json",remote:"tokenizer.json",maximum:24*1024*1024,hash:"0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"},
    {name:"model_quantized.onnx",remote:"onnx/model_quantized.onnx",maximum:145*1024*1024,hash:"f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193"}
  ]
} as const;
