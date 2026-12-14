import type {desktopLab} from "./desktop-lab";

export function draftWindow(lab:Awaited<ReturnType<typeof desktopLab>>){
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
  const t=(name:string)=>lab.page.getByTestId(name);
  const view=()=>lab.page.evaluate(()=>window.heyclaude.getView());
  const input=()=>t("composer-input");
  const prompts=()=>lab.events.filter(m=>m.type==="user_message");
  const wait=async(test:()=>Promise<boolean>,reason:string)=>{
    for(let i=0;i<100;i++){
      if(await test())return;
      await lab.page.waitForTimeout(55);
    }
    throw Error(reason);
  };
  const fill=async(text:string,images=0)=>{
    await input().fill(text);
    if(images){
      await lab.page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles(
        Array.from({length:images},(_,i)=>({name:i+".png",mimeType:"image/png",buffer:png})));
    }
    await expectDraft(text,images);
  };
  const expectDraft=async(text:string,count:number)=>{
    await wait(async()=>await input().count()>0&&await input().inputValue()===text&&await lab.page.locator(".composer img").count()===count,
      "wrong draft "+text);
  };
  return {t,view,input,prompts,wait,expectDraft,fill};
}
