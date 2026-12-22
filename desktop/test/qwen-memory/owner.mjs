// Only preloaded in a disposable SDK server whose IPC parent is its test lane.
// A crashed client cannot run the normal lane.close() cleanup.
if(!process.send||!process.connected)throw Error("Missing SDK test owner");
process.once("disconnect",()=>{
  setTimeout(()=>process.exit(1),6000).unref();
  process.kill(process.pid,"SIGTERM");
});
