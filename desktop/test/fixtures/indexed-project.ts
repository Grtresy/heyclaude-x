import type {Page} from "playwright-core";

// Existing libraries have an explicit document allowlist. Seed one through
// the legacy API so citation tests don't depend on the new workspace form.
export async function openIndexedProject(page:Page,name:string) {
  await page.evaluate(async title=>{
    const api=window.heyclaude;
    const selection=await api.pickProject();
    if(!selection)throw Error("Missing fixture directory");
    await api.createProject(selection.ticket,title,["md","txt","docx","pdf"]);
  },name);
  await page.getByTestId("project-switcher").click();
  await page.locator(".library-list").getByText(name,{exact:true}).click();
  await page.getByTestId("brief-panel").waitFor();
}
