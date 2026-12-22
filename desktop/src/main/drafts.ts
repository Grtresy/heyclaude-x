// Issue #20: the unsent text of each session's composer. One owner-only file (0600, atomic replace) in the app's
// data folder; nothing here is sent to a server. Writes are debounced; flush() writes at once (window hidden or
// closed, quitting). A draft is keyed by the session's ID as the session list knows it ("start": the start page).
// Issue #83: a draft's images go to their own file in draft-images/ beside it (0600, written at once); the list says
// which file is whose. At most DRAFT_MAX_IMAGE_SETS drafts keep images: older ones lose theirs, not their text.
import { cloneFile } from "./custom/attachment-store";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } from "../../../src/limits";
import {codePrefix,storedOptions,storedCodeStart,type CodeStart} from "./custom/code-starts";
import { isObject, readStateFile, reportStateWarning, writePrivateAtomic } from "./state-files";
import {checkDraftLength,DRAFT_MAX_CHARS} from "../shared/draft-limits";

export {DRAFT_MAX_CHARS};
export const DRAFT_MAX_SESSIONS = 200;
export const DRAFT_MAX_IMAGE_SETS = 20;
const replyPrefix=(id:string)=>"reply:"+createHash("sha256").update(id).digest("hex")+":";
const scoped=(id:string,scope:string)=>replyPrefix(id)+createHash("sha256").update(scope).digest("hex")+":";
const reserved=(key:string)=>key.startsWith("reply:")||key.startsWith("first-code:")||key.startsWith("chat:")||key.startsWith("project-code:");
const IMAGE_FILE = /^[0-9a-f]{32}\.json$/;

export interface DraftStoreOptions {
  file: string;
  delayMs?: number;
  write?: (file: string, data: string) => void;
  now?: () => number;
  /** Where images of drafts are kept (default: draft-images beside the file). */
  imageDir?: string;
}

type Entry = { folder?:string; preferences?:Omit<CodeStart["options"],"memoryOff">; code?:CodeStart; memoryOff?:boolean; text: string; at: number; images?: string };

export class DraftStore {
  private drafts = new Map<string, Entry>();
  // Keep undecodable rows out of executable drafts even if a new input later uses the same ID.
  private unreadable:unknown[]=[];
  private timer?: NodeJS.Timeout;
  private dirty = false;
  // Immutable files in the last published manifest must outlive a failed replacement.
  private committed=new Set<string>();
  private pending=new Set<string>();
  private editors=new Map<string,{
    id:string;
    save?:(text?:string,images?:Uint8Array[])=>void;
  }>();
  private readonly delayMs: number;
  private readonly write: (file: string, data: string) => void;
  private readonly now: () => number;
  private readonly imageDir: string;
  // Only existing drafts can supply a clone. No second cache of unsent images.
  private readonly imageHashes = new Map<string,string>();

  constructor(private options: DraftStoreOptions) {
    this.delayMs = options.delayMs ?? 800;
    this.write = options.write ?? writePrivateAtomic;
    this.now = options.now ?? Date.now;
    this.imageDir = options.imageDir ?? path.join(path.dirname(options.file), "draft-images");
    const stored = readStateFile(options.file, (data) => {
      const value: unknown = JSON.parse(data.toString("utf8"));
      if (!isObject(value) || !isObject(value.drafts)) throw new Error("草稿结构无效");
      if(value.unreadable!==undefined&&!Array.isArray(value.unreadable))throw new Error("待恢复草稿结构无效");
      return {drafts:value.drafts as Record<string,unknown>,unreadable:value.unreadable as unknown[]|undefined};
    });
    this.unreadable=stored?.unreadable??[];
    for (const [id, entry] of Object.entries(stored?.drafts ?? {})) {
      const firstCode=id.startsWith("first-code:");
      const code=firstCode&&isObject(entry)?storedCodeStart(entry.code):undefined;
      const preferences=isObject(entry)?storedOptions(entry.preferences):undefined;
      if(!isObject(entry)||entry.preferences!==undefined&&!preferences||typeof entry.text!=="string"||!Number.isFinite(entry.at)||
         entry.images!==undefined&&(typeof entry.images!=="string"||!IMAGE_FILE.test(entry.images))||
         entry.memoryOff!==undefined&&typeof entry.memoryOff!=="boolean"||firstCode&&!code){
        this.unreadable.push({id,entry});
        continue;
      }
      const {text,images,at}=entry;
      const folder=typeof entry.folder==="string"&&path.isAbsolute(entry.folder)&&!entry.folder.includes("\0")?entry.folder:undefined;
      if(text||images||preferences||entry.memoryOff===true)this.drafts.set(id,{code,text,at,preferences,folder,
        ...(entry.memoryOff===true?{memoryOff:true}:{}),...(images?{images}:{})});
    }
    this.committed=this.imageNames();
    if(this.unreadable.length)
      reportStateWarning("draft-rows:"+options.file,"部分草稿无法核验，原始记录和相关图片已保留。可继续编辑其他草稿。");
    else if(stored)this.removeStrayImages();
    for(const [key,entry] of [...this.drafts])if(entry.code?.waiting)this.restoreCode(key);
    if(this.dirty){
      this.flush();
      if(this.dirty)reportStateWarning("draft-recovery:"+options.file,"已在内存中取回待发草稿，但暂时写不进磁盘。请检查空间和权限。");
    }
  }

  /** A mounted session input owns its writes, even while the server renames the session. */
  edit(id:string) {
    const token=randomUUID();
    this.dropEditors(id);
    this.editors.set(token,{id});
    return token;
  }
  dropEditors(id:string) {
    for(const [token,r] of this.editors)if(r.id===id)this.editors.delete(token);
  }
  followEditors(from:string,to:string) {
    for(const r of this.editors.values())if(r.id===from&&!r.save)r.id=to;
  }
  redirectEditors(id:string,save:(text?:string,images?:Uint8Array[])=>void) {
    for(const r of this.editors.values())if(r.id===id&&!r.save)r.save=save;
  }
  writeEditor(token:string,text?:string,images?:Uint8Array[]) {
    const current=this.editors.get(token);
    if(!current)return; // Closed or explicitly deleted. Never recreate by the obsolete ID.
    if(text===undefined&&images===undefined){this.editors.delete(token);return;}
    checkDraftLength(text);
    if(current.save)current.save(text,images);
    else this.update(current.id,text,images);
  }
  update(id:string,text?:string,images?:Uint8Array[],folder?:string) {
    checkDraftLength(text);
    if(images!==undefined)this.setImages(id,images);
    if(text!==undefined)this.set(id,text);
    this.noteFolder(id,folder);
    this.flushChecked();
  }
  imageReference(id:string) {
    return this.drafts.get(id)?.images;
  }
  hasContent(id:string){
    const entry=this.drafts.get(id);
    return !!(entry?.text||entry?.images);
  }

  /** Leave room for a subsequent ordinary draft; never evict an in-flight attachment. */
  private checkRoom(images:boolean){
    const held=[...this.drafts].filter(([key])=>reserved(key));
    if(held.length>=DRAFT_MAX_SESSIONS-1||images&&held.filter(([,row])=>row.images).length>=DRAFT_MAX_IMAGE_SETS-1)
      throw Error("待取回的草稿较多，请先处理后再发送");
  }

  /** Admission must precede writing any image or removing the previous one. */
  private checkPosition(id:string,addingImages:boolean) {
    const current=this.drafts.get(id);
    if(!current && this.drafts.size>=DRAFT_MAX_SESSIONS && ![...this.drafts.keys()].some(key=>!reserved(key)))
      throw Error("待取回草稿已满，请先处理旧稿再保存");
    if(addingImages && !current?.images && this.drafts.size>=DRAFT_MAX_IMAGE_SETS &&
      [...this.drafts].filter(([key,row])=>reserved(key)&&row.images).length>=DRAFT_MAX_IMAGE_SETS)
      throw Error("待取回的图片草稿已满，请先处理旧稿再保存");
  }

  /** Reserve only for the original reconnect. No saved entry is ever automatically replayed. */
  reserveReply(id:string,scope:string,text:string,images:Uint8Array[],stable=id) {
    if(!id||!scope||text.length>DRAFT_MAX_CHARS||!text.trim()&&!images.length)
      throw Error("请等接续成功后再发送这条消息");
    this.checkRoom(!!images.length);
    const key=scoped(stable,scope)+randomUUID();
    this.setImages(id,images);
    this.set(id,text);
    this.rename(id,key);
    try {this.flushChecked();}
    catch(e){
      // Keep the editor's message on failure. Never leave a failed admission marked as in flight.
      this.rename(key,id);
      throw e;
    }
    const copy=this.queueCopy(key);
    return Object.assign((accepted:boolean)=>{
      if(!this.pending.delete(key))return false;
      if(accepted){this.delete(key);this.flushChecked();}
      return !accepted&&this.drafts.has(key);
    },{copy});
  }

  /** Each next-turn item owns a committed draft before the editor may be cleared. */
  reserveNext(id:string,stable:string,scope:string,text:string,images:Uint8Array[],memoryOff=false) {
    if(!id||!stable||!scope||!text.trim()&&!images.length)throw Error("需要排队的消息");
    checkDraftLength(text);
    this.checkRoom(!!images.length);
    const key=scoped(stable,scope)+randomUUID();
    const current=this.drafts.get(id);
    const same=!!current&&current.text===(text.trim()?text:"")&&this.matchesImages(id,images);
    if(same)this.rename(id,key);
    else {
      this.setImages(key,images);
      this.set(key,text);
    }
    if(memoryOff)this.drafts.get(key)!.memoryOff=true;
    try {this.flushChecked();}
    catch(error){
      if(same)this.rename(key,id);else this.delete(key);
      throw error;
    }
    return this.queueCopy(key);
  }

  private queueCopy(key:string) {
    this.pending.add(key);
    return {
      key,
      // A recovered or edited entry is never deleted by its old queue handle.
      keep:()=>this.pending.delete(key)&&this.drafts.has(key),
      drop:()=>{
        this.pending.delete(key);
        this.delete(key);
        this.confirmDeletion();
      },
      optOut:()=>{if(this.pending.has(key)&&this.drafts.has(key))this.memoryOff(key,true);},
    };
  }

  openReply(id:string,scope:string,cycle:boolean|"fresh"=false,welcome=false,stable?:string) {
    const prefix=scoped(id,scope);
    const otherPrefix=stable&&scoped(stable,scope);
    const available=(k:string)=>(k.startsWith(prefix)||!!otherPrefix&&k.startsWith(otherPrefix))&&!this.pending.has(k);
    const waiting=[...this.drafts.keys()].filter(available);
    const before=this.drafts.get(id);
    let recovered=false;
    if(cycle==="fresh"){
      // The last image may not even decode. Preserve the exact file and the original scope.
      if(before&&this.hasContent(id)) {
        const backup=(otherPrefix??prefix)+randomUUID();
        this.rename(id,backup);
        try {
          if(before.memoryOff)this.put(id,{text:"",memoryOff:true,at:this.now()});
          this.flushChecked();
        } catch(e){
          this.rename(backup,id);
          throw e;
        }
      }
    }else if(waiting.length && (cycle||!before&&!welcome)) {
      // Leave an unreadable attachment in its own slot. The next intact draft is still available.
      const other=waiting.find(k=>{try{this.snapshot(k);return true;}catch{return false;}});
      if(!other)throw Error("这份草稿图片暂时无法读取，已保留原稿");
      if(before&&this.hasContent(id))this.rename(id,(otherPrefix??prefix)+randomUUID());
      this.rename(other,id);
      if(before?.memoryOff)this.drafts.get(id)!.memoryOff=true;
      this.flushChecked();
      recovered=true;
    }
    const additional=[...this.drafts.keys()].some(available);
    return {...this.snapshot(id),additional,recovered,...(this.drafts.get(id)?.memoryOff?{memoryOff:true}:{})};
  }

  forgetReplies(id:string){
    const prefix=replyPrefix(id);
    for(const key of this.drafts.keys())if(key.startsWith(prefix)){
      this.pending.delete(key);
      this.delete(key);
    }
  }

  // Chat already has a stable draft ID. Its directory, body and images must survive a parked launch together.
  reserveChat(id:string,text:string,images:Uint8Array[]){
    if(!id||text.length>DRAFT_MAX_CHARS||!text.trim()&&!images.length)
      throw Error("无法完整保存首条消息，请检查消息长度");
    this.update("chat:"+id,text,images);
  }

  reserveCode(origin:string,start:CodeStart,text:string,images:Uint8Array[],from?:string) {
    const code=storedCodeStart(start);
    if(!code||!origin||text.length>DRAFT_MAX_CHARS||!text.trim()&&!images.length)
      throw Error("无法完整保存首条消息，请检查工作目录和消息长度");
    this.checkRoom(!!images.length);
    const key=codePrefix(origin)+randomUUID();
    // Move the editor's exact published image file if available; never consume unrelated content.
    const source=from&&this.drafts.get(from);
    const same=source&&source.text===text&&this.matchesImages(from!,images);
    if(same)this.rename(from!,key);
    else {
      this.setImages(key,images);
      this.set(key,text);
    }
    const entry=this.drafts.get(key)!;
    entry.code=code;
    entry.memoryOff=code.options.memoryOff||undefined;
    entry.at=this.now();
    this.pending.add(key);
    try {this.flushChecked();}
    catch(e){
      this.pending.delete(key);
      delete entry.code;
      if(same)this.rename(key,from!);else this.delete(key);
      throw e;
    }
    return key;
  }

  private matchesImages(id:string,images:Uint8Array[]){
    const before=this.getImages(id,true);
    return before.length===images.length&&before.every((image,i)=>image.equals(images[i]));
  }

  listCode(origin:string) {
    const prefix=codePrefix(origin);
    return [...this.drafts.entries()].flatMap(([key,row])=>
      key.startsWith(prefix)&&row.code&&!this.pending.has(key)?
        [{key,...row.code,at:row.at,title:row.text.trim().replace(/\s+/g," ").slice(0,40)||"图片"}]:[]);
  }

  disableCode(key:string) {
    const entry=this.drafts.get(key);
    if(!entry?.code||!this.pending.has(key))throw Error("找不到待发草稿");
    entry.code.options.memoryOff=true;
    entry.memoryOff=true;
    this.schedule();
    this.flushChecked();
  }

  parkCode(key:string,session:string){
    const code=this.drafts.get(key)?.code;
    if(!code||!this.pending.has(key))throw Error("找不到待发草稿");
    code.waiting=session;
    this.schedule();
    this.flushChecked();
  }

  /** Closing a queued session must also preserve a later, independent draft in that editor. */
  unparkCode(key:string) {
    this.restoreCode(key);
    this.flushChecked();
  }

  private restoreCode(key:string) {
    this.pending.delete(key);
    const code=this.drafts.get(key)?.code;
    if(!code?.waiting)return;
    const session=code.waiting;
    const next=this.drafts.get(session);
    const sibling=key.slice(0,-36)+randomUUID();
    const original={...code,waiting:undefined};
    let published=false;
    if(next&&!reserved(session)) {
      next.code=original;
      if(original.options.memoryOff)next.memoryOff=true;
      this.rename(session,sibling);
      published=true;
    }
    this.redirectEditors(session,(text,images)=>{
      if(published && !this.drafts.get(sibling)?.code)return; // already reopened or discarded
      if(images!==undefined)this.setImages(sibling,images);
      if(text!==undefined)this.set(sibling,text);
      const follow=this.drafts.get(sibling);
      if(follow){
        follow.code=original;
        if(original.options.memoryOff)follow.memoryOff=true;
      }
      published=!!follow;
      this.flushChecked();
    });
    delete code.waiting;
    this.schedule();
  }

  openCode(key:string,target:string){
    const entry=this.drafts.get(key);
    if(this.pending.has(key)||!entry?.code)throw Error("首条消息已处理或仍在等待");
    this.snapshot(key);
    const current=this.drafts.get(target);
    if(current&&(current.text||current.images)){
      current.code={...entry.code,options:this.preferences(target)??{model:"",mode:"ask",effort:null,memoryOff:current.memoryOff}};
      this.rename(target,key.slice(0,-36)+randomUUID());
    }
    // Older parked follow-ups retained the opt-out only in their launch options.
    if(entry.code.options.memoryOff)entry.memoryOff=true;
    const {model,mode,effort}=entry.code.options;
    entry.preferences={model,mode,effort};
    if(!entry.code.projectId)entry.folder=entry.code.workspace;
    delete entry.code;
    this.rename(key,target);
    this.flushChecked();
  }

  finishCode(key:string) {
    this.pending.delete(key);
    if(!this.drafts.get(key)?.code)return;
    this.delete(key);
    this.flush();
  }

  // The path is only a local discovery hint. Recompute the key from the active endpoint before listing it.
  private noteFolder(id:string,folder?:string) {
    const row=this.drafts.get(id);
    if(row&&folder&&row.folder!==folder){row.folder=folder;this.schedule();}
  }

  folderDrafts(keyFor:(folder:string)=>string) {
    const found=new Map<string,number>();
    for(const [key,row] of this.drafts){
      if(!row.folder||!this.hasContent(key))continue;
      const target=keyFor(row.folder);
      if(key===target||key.startsWith(scoped(target,"welcome")))
        found.set(row.folder,Math.max(found.get(row.folder)??0,row.at));
    }
    return [...found].sort((a,b)=>b[1]-a[1]).map(([folder])=>folder);
  }

  entriesWithPrefix(prefix:string) {
    return [...this.drafts].filter(([key])=>key.startsWith(prefix))
      .map(([key,entry])=>({id:key.slice(prefix.length),updatedAt:entry.at})).sort((a,b)=>b.updatedAt-a.updatedAt);
  }

  // Keep opt-out on the entry itself so pending messages and editor settings cannot disagree.
  preferences(id:string) {
    const entry=this.drafts.get(id);
    return entry?.preferences && {...entry.preferences,...(entry.memoryOff?{memoryOff:true}:{})};
  }

  savePreferences(id:string,value:CodeStart["options"]) {
    const options=storedOptions(value);
    if(!options)throw Error("无效的草稿选项");
    const {memoryOff,...preferences}=options;
    this.put(id,{text:"",...this.drafts.get(id),preferences,memoryOff,at:this.now()});
    this.flushChecked();
  }

  memoryOff(id:string,off?:boolean) {
    const current=this.drafts.get(id);
    if(off===undefined)return current?.memoryOff===true;
    if(!off&&!current?.images&&!current?.text&&!current?.preferences)this.delete(id);
    else this.put(id,{text:"",...current,memoryOff:off||undefined,at:this.now()});
    this.flush();
    if(this.dirty)throw new Error("未能保存记忆选项，本次仅在内存中生效，请检查磁盘空间");
    return off;
  }

  get(id: string): string {
    return this.drafts.get(id)?.text ?? "";
  }

  /** An empty text removes the draft (the message was sent, or the box cleared), unless it still has images. */
  set(id: string, text: string): void {
    if (typeof id !== "string" || !id || typeof text !== "string") return;
    checkDraftLength(text);
    const value = text;
    const entry = this.drafts.get(id);
    if (!value.trim()) {
      if (!entry?.text) return;
      if (entry.images || entry.memoryOff || entry.preferences) { entry.text = ""; this.schedule(); } else this.delete(id);
      return;
    }
    if (entry?.text === value) return;
    this.put(id, { ...entry, text: value, at: this.now() });
  }

  snapshot(id:string) {
    const images=this.getImages(id,true);
    return {text:this.get(id),images:images.map(b=>new Uint8Array(b))};
  }

  /** Issue #83: the images waiting in a draft's composer (nothing when they cannot be read back). */
  getImages(id: string,strict=false): Buffer[] {
    const name = this.drafts.get(id)?.images;
    if (!name) return [];
    try {
      const raw=fs.readFileSync(path.join(this.imageDir,name),"utf8");
      const value: unknown = JSON.parse(raw);
      if(cloneFile)this.imageHashes.set(name,createHash("sha256").update(raw).digest("hex"));
      if (!isObject(value) || !Array.isArray(value.images) || !value.images.length ||
          value.images.length>MAX_USER_IMAGES || !value.images.every(b=>typeof b==="string"))throw Error();
      const decoded=value.images.map(b=>Buffer.from(b,"base64"));
      if(decoded.some((b,i)=>!b.length||b.toString("base64")!==(value.images as string[])[i])||
        decoded.reduce((sum,b)=>sum+b.length,0)>MAX_USER_IMAGE_TOTAL_BYTES)throw Error();
      return decoded;
    } catch {
      if(strict)throw new Error("草稿图片无法完整读回，原稿已保留");
      return [];
    }
  }

  /** Issue #83: no images removes them (sent, or all removed). Within the limits of one message, or refused. */
  setImages(id: string, images: Uint8Array[]): void {
    if (typeof id !== "string" || !id || !Array.isArray(images) || !images.every(i => i instanceof Uint8Array)) return;
    const entry = this.drafts.get(id);
    if (!images.length) {
      if (!entry?.images) return;
      this.removeImageFile(entry.images);
      delete entry.images;
      if (!entry.text && !entry.memoryOff && !entry.preferences) this.drafts.delete(id);
      this.schedule();
      return;
    }
    if (images.length > MAX_USER_IMAGES || images.reduce((n, i) => n + i.byteLength, 0) > MAX_USER_IMAGE_TOTAL_BYTES) throw new Error("草稿里的图片超出一条消息的上限");
    this.checkPosition(id,true);
    const name = randomBytes(16).toString("hex") + ".json";
    const raw=JSON.stringify({images:images.map(i=>Buffer.from(i).toString("base64"))});
    const hash=createHash("sha256").update(raw).digest("hex");
    writePrivateAtomic(path.join(this.imageDir,name),raw,tmp=>{
      if(!cloneFile)return false;
      for(const [candidate,key] of this.imageHashes){
        if(key!==hash)continue;
        let fd:number|undefined;
        try{
          fd=fs.openSync(path.join(this.imageDir,candidate),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
          const st=fs.fstatSync(fd);
          if(st.isFile()&&st.nlink===1&&st.size===raw.length&&fs.readFileSync(fd,"utf8")===raw)
            return cloneFile(fd,tmp,0o600);
        }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
        finally{if(fd!==undefined)fs.closeSync(fd);}
      }
      return false;
    });
    if(cloneFile)this.imageHashes.set(name,hash);
    if (entry?.images && entry.images !== name) this.removeImageFile(entry.images);
    this.put(id, { ...entry, text: entry?.text ?? "", at: this.now(), images: name });
    const withImages = [...this.drafts].filter(([, e]) => e.images);
    for (const [other] of withImages.filter(([key])=>!reserved(key)).slice(0, Math.max(0, withImages.length - DRAFT_MAX_IMAGE_SETS))) this.setImages(other, []);
  }

  delete(id: string): void {
    const entry = this.drafts.get(id);
    if (!entry) return;
    if (entry.images) this.removeImageFile(entry.images);
    this.drafts.delete(id);
    this.schedule();
  }

  private put(id: string, entry: Entry) {
    this.checkPosition(id,false);
    this.drafts.delete(id); // re-insert so the newest are kept when trimming
    this.drafts.set(id, entry);
    while (this.drafts.size>DRAFT_MAX_SESSIONS)this.delete([...this.drafts.keys()].find(key=>!reserved(key))??id);
    this.schedule();
  }

  private imageNames(){return new Set([...this.drafts.values()].flatMap(e=>e.images?[e.images]:[]));}

  private removeImageFile(name: string) {
    this.imageHashes.delete(name);
    if(this.committed.has(name))return;
    try { fs.unlinkSync(path.join(this.imageDir, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("未能删除草稿图片"); }
  }

  /** Reclaim uncommitted writes only when all potentially owning manifests are accounted for. */
  private removeStrayImages() {
    let names: string[];
    try {
      const base=path.basename(this.options.file)+".";
      const siblings=fs.readdirSync(path.dirname(this.options.file));
      if(siblings.some(name=>name.startsWith(base+"corrupt-")||name.startsWith(base+"unreadable-")))return;
      names=fs.readdirSync(this.imageDir);
    } catch { return; }
    const used = this.committed;
    for (const name of names) if (IMAGE_FILE.test(name) && !used.has(name)) this.removeImageFile(name);
  }

  // Preserve an occupied destination as a separate, cycleable draft. Publish both changes together.
  beginContinuation(id:string,link:string,off:boolean,folder?:string) {
    const previous=this.drafts.get(id);
    const backup=scoped(id,"welcome")+randomUUID();
    if(!previous||this.hasContent(id))this.checkRoom(false);
    if(this.drafts.size>=DRAFT_MAX_SESSIONS&&(!previous||this.hasContent(id)))
      throw Error("草稿已满，请先处理旧稿");
    if(this.hasContent(id))this.rename(id,backup);
    this.put(id,{folder,text:link,at:this.now(),memoryOff:off||previous?.memoryOff||undefined});
    try {this.flushChecked();}
    catch(error){
      this.drafts.delete(id);
      this.drafts.delete(backup);
      if(previous)this.drafts.set(id,previous);
      throw error;
    }
  }

  moveIntoEmpty(from:string,to:string,folder?:string) {
    if(!this.drafts.has(from))return "empty";
    if(this.hasContent(to))return "conflict";
    const empty=this.drafts.get(to);
    this.rename(from,to);
    const moved=this.drafts.get(to)!;
    const original=moved.memoryOff,oldFolder=moved.folder;
    moved.folder=folder;
    if(empty?.memoryOff)moved.memoryOff=true;
    try {this.flushChecked();}
    catch(error){
      moved.memoryOff=original;
      moved.folder=oldFolder;
      this.rename(to,from);
      if(empty)this.drafts.set(to,empty);
      throw error;
    }
    return "moved";
  }

  /** A new session gets its server ID after connecting: move its draft along. */
  rename(from: string, to: string): void {
    if (from === to) return;
    const entry = this.drafts.get(from);
    if (!entry) return;
    this.drafts.delete(from);
    this.delete(to);
    this.drafts.set(to, entry);
    this.schedule();
  }

  /** Write now if anything changed. A failed write keeps the drafts in memory and is tried again on the next change. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.write(this.options.file, JSON.stringify({ drafts: Object.fromEntries(this.drafts),
        ...(this.unreadable.length?{unreadable:this.unreadable}:{}) }));
      const previous=this.committed;
      this.committed=this.imageNames();
      for(const name of previous)this.removeImageFile(name);
    } catch {
      this.dirty = true;
      console.error("未能保存输入框草稿，内容仍在内存里");
    }
  }

  confirmDeletion(){
    this.flush();
    if(this.dirty)throw new Error("当前窗口已移除草稿，但删除未能写入磁盘，重启后草稿可能重新出现。请检查磁盘空间。");
  }

  flushChecked(){
    this.flush();
    if(this.dirty)throw new Error("未能确认草稿已保存，请检查磁盘空间");
  }

  private schedule() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    this.timer.unref?.();
  }
}
