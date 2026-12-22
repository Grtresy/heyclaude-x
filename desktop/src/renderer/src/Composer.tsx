import { formatShare } from "../../shared/share";
import { IncomingShare } from "./custom/ShareInbox";
import { SessionReferences } from "./SessionReferences";
import { parseSessionLink, sessionLinks } from "../../shared/session-links";
import { useContext, lazy, Suspense, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref, type ReactNode } from "react";
import type { EffortLevel, FilesTarget, ImageMeta, ModelChoice, Mode, SessionAux, SessionView } from "../../shared/types";
import { canContinueTurn, contextMeter, effortName, fuzzyFiles } from "./presentation";
import { pastedFiles, slashMenu } from "./composer-extras";
import {DRAFT_MAX_CHARS,draftLimitMessage} from "../../shared/draft-limits";
import { concreteEffort } from "../../shared/effort";
import { MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } from "../../../../src/limits";
import { MIB, fitDecision, fitImage } from "./image-fit";

import { Icon } from "./Icon";
import { shortcutLabel, windows } from "./host-ui";
import { withSideCommand } from "./SideQuestionCard";
const PluginStatus = lazy(() => import("./plugins/PluginStatus"));
const KeepWarmButton = lazy(() => import("./plugins/KeepWarmButton"));

const api = window.heyclaude;
// E2: each mode says whether it will ask you, not who does the asking.
export const MODES: Array<{ id: Mode; label: string; hint: string }> = [
  { id: "ask", label: "每次询问", hint: "每一步都先问你" },
  { id: "acceptEdits", label: "自动编辑", hint: "改文件不问，其余问你" },
  { id: "auto", label: "自动审批", hint: "常规操作自动放行，有风险才问" },
  { id: "plan", label: "计划", hint: "只调查不动手，先给你看计划" },
  { id: "bypass", label: "全部放行", hint: "什么都不问" },
];
/** Owner's decision (2026-11-24): switching into Bypass is confirmed every time; this is the confirmation's text. */
export const BYPASS_CONFIRM = "切换到「全部放行」模式？\n\n之后这个会话里 Claude 的所有操作都直接执行，不再询问，包括删除文件、危险命令、读取密钥和凭据文件、访问内网地址、修改定时任务。命令以你的身份在整台电脑上运行，不限于这个文件夹。\n\n只在你信任这次任务、并且会看着它的时候使用。";

/** What the conversation may do to the composer: the suggestion buttons fill and focus it. */
export interface ComposerHandle {
  forgetImported?(name:string):void;
  setDraft(text: string): void; restoreDraft(text: string): void; focus(): void;
  /** Sends what is in the box, exactly as Enter would (A8: 重试 after a first message did not start). */
  submit(): void;
  /** Puts a message back (issues #83, #84): its text before what is in the box, its images after those attached. */
  restoreMessage(text: string, images: Uint8Array[], recovery?:string): void;
}

/**
 * Issue #21: an image waiting in the composer. Its bytes stay in this window until the message is sent; the main
 * process checks them again, and afterwards only the type and size are kept.
 */
export interface Attachment { id: string; bytes: Uint8Array; meta: ImageMeta & { bytes: number }; preview?: string; shrunkFrom?: number }

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
export const isImageFile = (file: { type: string; name: string }) => file.type.startsWith("image/") || IMAGE_FILE.test(file.name);
/** The type a file says it has (dropped files may carry none): enough to choose how to shrink it. */
const claimedType = (file: { type: string; name: string }) => file.type
  || ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as Record<string, string>)[/\.(\w+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ""] || "";
/** The pasted files to attach: only when the clipboard has no plain text (copying table cells also carries a picture of them). */
export function pastedImages(data: { types: readonly string[]; files: ArrayLike<File> }): File[] {
  if (data.types.includes("text/plain")) return [];
  return Array.from(data.files).filter(isImageFile);
}
/** Why one more image cannot join the attachments, if it cannot. */
export function attachmentProblem(current: Array<{ meta: { bytes: number } }>, next: { bytes: number }): string | undefined {
  if (current.length >= MAX_USER_IMAGES) return `一条消息最多带 ${MAX_USER_IMAGES} 张图片`;
  if (current.reduce((total, a) => total + a.meta.bytes, 0) + next.bytes > MAX_USER_IMAGE_TOTAL_BYTES) return `一条消息里的图片加起来最多 ${MAX_USER_IMAGE_TOTAL_BYTES / 1024 / 1024} MiB`;
  return undefined;
}
const readPreview = (file: Blob) => new Promise<string | undefined>((resolve) => {
  if (typeof FileReader === "undefined") { resolve(undefined); return; }
  const reader = new FileReader();
  reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
  reader.onerror = () => resolve(undefined);
  reader.readAsDataURL(file);
});

async function decodeImage(bytes:Uint8Array){
  const meta=await api.inspectImage(bytes);
  const preview=await readPreview(new Blob([bytes as BlobPart],{type:meta.mimeType}));
  return {id:crypto.randomUUID(),bytes,meta,preview};
}

/** Construct the entire seed before exposing an editable input. Do not drop a broken picture silently. */
export async function composerSeed(text:string,images:Uint8Array[]){
  const initialAttachments:Attachment[]=[];
  for(const bytes of images) {
    const attachment=await decodeImage(bytes);
    const problem=attachmentProblem(initialAttachments,attachment.meta);
    if(problem)throw Error(problem);
    initialAttachments.push(attachment);
  }
  return {initialDraft:text,initialAttachments};
}

/**
 * The draft lives here, not in the conversation (issue #19): a keystroke re-renders the composer alone, never the
 * message list. `initialDraft` and `onDraftChange` are the seam for keeping a draft per session (issue #20).
 * Wait for local admission before clearing replies. A delayed rejection must never replace a new draft.
 */
export function Composer({ owner, view, mode, onMode, onError, files, onSend, onQueue, onContinue, initialDraft = "", initialReference, initialAttachments = [], onDraftChange, onImagesChange, onRecovered, onRestoreFailed, ref, welcome, environment, onEnvironment, onModel, filesTarget, onFilesChange }: {
  view: SessionView; mode: Mode; onMode: (m: Mode) => void; onError: (e: unknown) => void;
  files: string[]; onSend: (text: string, images: Uint8Array[], references?: string[]) => Promise<void | "keep-draft">; onContinue?: () => void;
  /** Issue #93: sends the message after the running turn ends (onSend while busy joins the running turn). */
  onQueue?: (text: string, images: Uint8Array[], references?: string[]) => Promise<void | "keep-draft">;
  welcome?: boolean; environment?: ReactNode; onEnvironment?: () => void;
  /** Where dropped files resolve: the session (default), or on the start page the chosen folder (undefined: none chosen yet). */
  filesTarget?: FilesTarget; onFilesChange?: () => Promise<void>;
  onModel?: (choice: { model?: string; effort?: EffortLevel | null }) => void;
  /** The server whose model list fills the model menu when the session has not reported one (the start page). */
  owner?: string;
  initialAttachments?:Attachment[]; initialDraft?: string; initialReference?:string; onDraftChange?: (text: string) => void; ref?: Ref<ComposerHandle>;
  /** Issue #83: the attached images changed (added, removed, sent, put back). */
  onImagesChange?: (images: Uint8Array[]) => void;
  onRecovered?:(token:string)=>Promise<void>;
  onRestoreFailed?:()=>void;
}) {
  // Only a just-requested continuation can preselect a link. Restored text still needs explicit confirmation.
  const linked=initialReference&&initialReference===initialDraft?[initialReference]:[];
  const [draft, setDraftState] = useState(linked.length?"":initialDraft);
  const dismissedSuggestion = useRef<SessionView["promptSuggestion"]>(undefined);
  const incomingSuggestion = useRef(view.promptSuggestion);
  incomingSuggestion.current = view.promptSuggestion;
  const draftChanged = useRef(onDraftChange);
  draftChanged.current = onDraftChange;
  const [references, setReferences] = useState<string[]>(linked);
  const refs = useRef<string[]>(linked);
  const compose = (text: string, links = refs.current) => [text, ...links].filter(Boolean).join("\n");
  const setDraft = (text: string, links = refs.current) => {
    const stored = compose(text, links);
    if(stored.length>DRAFT_MAX_CHARS){onError(new Error(draftLimitMessage));return false;}
    dismissedSuggestion.current = incomingSuggestion.current;
    latestDraft.current=text;
    setDraftState(text);
    refs.current = links;
    setReferences(links);
    draftChanged.current?.(stored);
    return true;
  };
  function attachReferences(links: string[], text = draft) {
    const next = [...new Set([...refs.current, ...links])];
    if (next.length > 8) return onError(Error("每条消息最多引用 8 个会话"));
    setDraft(text, next);
  }
  const pendingLinks = draft.includes("heyclaude://sessions/") ? sessionLinks(draft) : [];
  const imagePicker = useRef<HTMLInputElement>(null);
  const attachMenu = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const restoreDraft = (text: string) => setDraft([text, latestDraft.current].filter(Boolean).join("\n"));
  useEffect(()=>{
    const quote=(event:Event)=>{
      const message=(event as CustomEvent<string>).detail;
      if(!input.current || input.current.disabled || typeof message!=="string") return;
      setDraft([latestDraft.current,message].filter(Boolean).join("\n")+"\n");
      event.preventDefault();
      requestAnimationFrame(()=>input.current?.focus());
    };
    window.addEventListener("heyclaude:quote",quote);
    return ()=>window.removeEventListener("heyclaude:quote",quote);
  },[]);
  const insertedFiles = useRef<{before:string;after:string;names:string[];start:number;end:number} | undefined>(undefined);
  // The handle is made once; it reaches the current send (and its checks) through this ref.
  const submit = useRef<() => void>(() => {});
  useImperativeHandle(ref, () => ({ setDraft, restoreDraft, focus: () => input.current?.focus(), submit: () => submit.current(),
    forgetImported: name => {
      const record=insertedFiles.current;
      if (!record || !record.names.includes(name) || record.after!==latestDraft.current) return;
      record.names=record.names.filter(n=>n!==name);
      record.after=record.names.length ? record.before.slice(0,record.start)+formatPaths(record.names)+" "+record.before.slice(record.end) : record.before;
      setDraft(record.after);
    },
    restoreMessage }), []);
  const mounted = useRef(true);
  const processing = useRef(0);
  const admitting=useRef(false);
  const [locked,lock]=useState(false);
  const [preparing,setPreparing] = useState(false);
  async function prepare(action:Promise<unknown>, refresh = false) {
    processing.current++;
    setPreparing(true);
    try {
      try { await action; }
      finally { if (mounted.current && refresh) await onFilesChange?.(); }
    } catch (e) { onError(e); }
    finally { processing.current--; if (!processing.current && mounted.current) setPreparing(false); }
  }
  const shown = useRef(view.meta?.id);
  shown.current = view.meta?.id;
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [selection, setSelection] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [attachments, setAttachmentsState] = useState<Attachment[]>(initialAttachments);
  const attached = useRef<Attachment[]>([]);
  attached.current = attachments;
  const imagesChanged = useRef(onImagesChange);
  imagesChanged.current = onImagesChange;
  // Issue #83: every change of the attached images is reported, so the draft keeps them too.
  const setAttachments = (next: Attachment[]) => { attached.current = next; setAttachmentsState(next); imagesChanged.current?.(next.map(a => a.bytes)); };
  /** Images put back from a saved draft or a message that did not go out: checked again like newly attached ones. */
  function restoreMessage(text:string,images:Uint8Array[],recovery?:string) {
    if(!recovery){if(text&&!restoreDraft(text))return;if(images.length)void prepare(restoreImages(images));return;}
    if(compose([text,latestDraft.current].filter(Boolean).join("\n")).length>DRAFT_MAX_CHARS){
      onRestoreFailed?.();
      onError(Error("合并后超过草稿上限，待取回的图文仍单独保留。"));return;
    }
    void prepare((async()=>{
      const ok=!images.length||await restoreImages(images,true);
      if(!mounted.current)return;
      if(!ok)throw new Error("图片未能全部放回输入框。请在原会话中切换草稿。");
      if(text&&!restoreDraft(text)){onRestoreFailed?.();return;}
      await onRecovered?.(recovery);
    })().catch(error=>{
      if(mounted.current)onRestoreFailed?.();
      throw error;
    }));
  }
  async function restoreImages(list: Uint8Array[],atomic=false) {
    const restored:Attachment[]=[];
    for (const bytes of list) {
      try {
        const image=await decodeImage(bytes);
        if(!mounted.current || attachmentProblem([...attached.current,...restored],image.meta))return;
        restored.push(image);
      } catch { if(atomic)return false; }
    }
    if(!mounted.current||!restored.length)return false;
    const batch=[...attached.current];
    for(const a of restored){
      if(attachmentProblem(batch,a.meta))return false;
      batch.push(a);
    }
    setAttachments(batch);
    return true;
  }
  useEffect(() => {
    if (draft || attachments.length) dismissedSuggestion.current = view.promptSuggestion;
  }, [draft, attachments.length, view.promptSuggestion]);
  const suggestion = !draft && !attachments.length && view.live && view.status === "ready" && view.aux?.queueAhead === undefined &&
    dismissedSuggestion.current !== view.promptSuggestion ? view.promptSuggestion?.text : undefined;
  const busy = view.status === "busy";
  const reconnecting = view.status === "reconnecting";
  // Issue #17: a server that queues messages takes one while Claude works; it joins the running turn's input.
  const canQueue = view.live && busy && view.aux?.queueMessages === true;
  // While a saved conversation reconnects silently, sending waits for it in the main process.
  const canSend = !preparing && view.aux?.queueAhead === undefined && (view.live && (view.status === "ready" || canQueue) || !!view.autoResuming || !!view.resumeOnSend) && (!!draft.trim() || references.length > 0 || attachments.length > 0);
  // “继续” only by clicking: Enter on an empty box does nothing, and it is never focused for you.
  const canContinue = view.aux?.queueAhead === undefined && !!onContinue && view.live && view.status === "ready" && !draft.trim() && !references.length && canContinueTurn(view.items) && !attachments.length;
  // Issue #93: while Claude works, Enter queues the message for the next turn and ⌘Enter puts it into this one.
  const canQueueNext = !preparing && !!onQueue && view.live && busy && view.aux?.queueAhead === undefined && (!!draft.trim() || references.length > 0 || attachments.length > 0);
  const timing = !!onQueue && view.live && busy;
  function send(how: "now" | "next" = "now") {
    if (admitting.current || processing.current || importing || (how === "now" ? !canSend : !canQueueNext)) return;
    const deliver = how === "now" ? onSend : onQueue!;
    const text = draft;
    if (references.length && text.trimStart().startsWith("/")) return onError(Error("请在普通消息中引用会话"));
    const images = attachments;
    admitting.current=true;
    lock(true);
    Promise.resolve().then(()=>deliver(compose(text, references),images.map(a=>a.bytes),references.length ? references : undefined)).then(result=>{
      if(result==="keep-draft")return;
      if(mounted.current&&latestDraft.current===text&&attached.current===images){
        // First messages have already been moved or retained by the main process.
        if(welcome){refs.current=[];setReferences([]);setDraftState("");setAttachmentsState([]);}
        else {setDraft("", []);setAttachments([]);}
      }
    },onError).finally(()=>{
      admitting.current=false;
      if(mounted.current)lock(false);
    });
  }
  submit.current = () => send();
  /** Issue #21: pasted or dropped images. A server that cannot take them gets none: say so instead of attaching. */
  async function attach(images: File[]) {
    if (!images.length) return;
    if (view.aux?.images !== true && !view.autoResuming && !view.resumeOnSend) { onError(new Error("图片没有添加：这个服务器不支持随消息发送图片，请升级服务器。")); return; }
    for (const file of images) {
      try {
        if (attached.current.length >= MAX_USER_IMAGES) { onError(new Error(`图片没有添加：一条消息最多带 ${MAX_USER_IMAGES} 张图片`)); return; }
        // Too large for Claude (or for what is left of this message): shrink it here instead of refusing it.
        const used = attached.current.reduce((total, a) => total + a.meta.bytes, 0);
        let bytes = new Uint8Array(await file.arrayBuffer());
        const decision = fitDecision(bytes.byteLength, claimedType(file), used);
        if ("problem" in decision) { onError(new Error(`${file.name || "图片"} 没有添加：${decision.problem}`)); continue; }
        let blob: Blob = file, shrunkFrom: number | undefined;
        if ("target" in decision) {
          const fitted = await fitImage(file, claimedType(file), decision.target).catch(() => undefined);
          if (!fitted) { onError(new Error(`${file.name || "图片"} 没有添加：图片太大（${MIB(bytes.byteLength)}），压缩后仍然放不下`)); continue; }
          shrunkFrom = bytes.byteLength; blob = fitted.blob;
          bytes = new Uint8Array(await blob.arrayBuffer());
        }
        const meta = await api.inspectImage(bytes);
        if (!mounted.current) return;
        const problem = attachmentProblem(attached.current, meta);
        if (problem) { onError(new Error(`图片没有添加：${problem}`)); return; }
        const attachment: Attachment = { id: `${Date.now()}-${Math.random()}`, bytes, meta, preview: await readPreview(blob), shrunkFrom };
        if (!mounted.current) return;
        setAttachments([...attached.current, attachment]);
      } catch (e) { onError(e); }
    }
  }
  // The / menu, as in Claude: Claude Code's commands while the first word is being typed. Choosing one only fills the
  // box; the message is sent (and the command run by Claude Code) when you press Enter again.
  const [slashDismissed, setSlashDismissed] = useState(false);
  // `/btw` joins the list where this session's server answers side questions (SideQuestionCard.tsx).
  const commands = useMemo(() => withSideCommand(view.aux?.commands, view), [view.aux?.commands, view.aux?.sideQuestion, view.live]);
  // Skills from this computer's ~/.claude/skills, listed after Claude Code's commands when the server was told about them.
  const skills = view.aux?.localSkills;
  const slash = !reconnecting && !slashDismissed && (commands?.length || skills?.length) ? draft.slice(0, caret).match(/^\/([^\s/]*)$/) : null;
  const slashQuery = slash ? slash[1].toLowerCase() : null;
  const commandMatches = useMemo(() => slashQuery === null ? [] : slashMenu(commands, skills, slashQuery), [commands, skills, slashQuery]);
  useEffect(() => { setSelection(0); }, [slashQuery]);
  function chooseCommand(name: string) {
    const rest = draft.replace(/^\/[^\s/]*/, "");
    const next = `/${name}${rest.startsWith(" ") ? rest : " " + rest}`;
    setDraft(next); setSlashDismissed(true);
    const at = name.length + 2;
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(at, at); });
  }
  const match = !welcome && !reconnecting && !dismissed && draft.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/);
  const query = match ? match[1] : null;
  const matches = useMemo(() => query === null ? [] : fuzzyFiles(files, query, 12), [files, query]);
  useEffect(() => { setSelection(0); }, [query]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (input.current) { input.current.style.height = "auto"; input.current.style.height = Math.min(input.current.scrollHeight, 180) + "px"; }
  }, [draft]);
  function formatPaths(files:string[]) { return files.map(name=>/\s/.test(name) ? String.fromCharCode(96)+name+String.fromCharCode(96) : name).join(" "); }
  function insert(path: string, formatted = false, names?:string[]) {
    const current = input.current?.value ?? draft;
    const position = input.current?.selectionStart ?? current.length;
    const currentMatch = !dismissed && current.slice(0, position).match(/(?:^|\s)@([^\s@]*)$/);
    const start = currentMatch ? position - currentMatch[1].length - 1 : position;
    const end = currentMatch ? position : (input.current?.selectionEnd ?? start);
    const text = !formatted && /\s/.test(path) ? `\`${path}\`` : path;
    const next = current.slice(0, start) + text + " " + current.slice(end);
    if (names) insertedFiles.current={before:current,after:next,names,start,end};
    setDraft(next); setDismissed(true);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + text.length + 1, start + text.length + 1); });
  }
  // The start page has no session yet: dropped files resolve against the folder chosen there.
  const target: FilesTarget | undefined = welcome ? filesTarget : view.meta?.id;
  const targetKey = !target || typeof target === "string" ? target : "draftId" in target ? target.draftId : target.workspace;
  const activeTarget = useRef(targetKey);
  activeTarget.current = targetKey;
  useEffect(() => { setOutside([]); },[targetKey]);
  async function drop(filesToDrop: File[]) {
    if (welcome && !target && filesToDrop.some((file) => !isImageFile(file))) { onError(new Error("先选择文件夹，再拖入文件"));
      return; }
    const paths: string[] = [];
    const images: File[] = [];
    const outside: string[] = [];
    let refused = false;
    for (const file of filesToDrop) {
      let absolute = "";
      try {
        absolute = api.droppedFilePath(file);
        if (!absolute) throw new Error("missing path");
        if (!target) throw new Error("no workspace");
        paths.push(await api.resolveWorkspacePath(target, absolute));
      } catch {
        // Issue #21: an image from outside the workspace (Finder, a browser) is sent with the message, not referenced.
        if (isImageFile(file)) images.push(file);
        // Other files and folders from this computer can be copied into the workspace (one click, below).
        else if (absolute) outside.push(absolute);
        else refused = true;
      }
    }
    if (!mounted.current || activeTarget.current !== targetKey) return;
    if (paths.length) insert(formatPaths(paths), true, paths);
    if (outside.length) setOutside(outside);
    if (refused) onError(new Error("只能引用当前文件夹里的文件；文件夹外只能拖入图片"));
    await attach(images);
  }
  // Files dropped from outside the folder, waiting for "复制到文件夹". Copying is the user's click, never automatic.
  const [outside, setOutside] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  // "添加文件…": the main process opens the file dialog and sorts what was chosen like dropped files. A7: files from
  // outside the folder wait in the same bar as dropped ones, so copying them in is always the user's second click.
  async function pickFiles() {
    const session = view.meta?.id;
    if (reconnecting || !target) return;
    try {
      const picked = await api.pickFiles(target);
      if (!picked || !mounted.current || shown.current !== session || activeTarget.current !== targetKey) return;
      if (picked.problems.length) onError(new Error(picked.problems.join("\n")));
      const paths = [...picked.inside];
      if (paths.length) insert(formatPaths(paths), true, paths);
      if (picked.outside.length) setOutside(picked.outside);
      await attach(picked.images.map((image) => new File([image.bytes as BlobPart], image.name, { type: image.mimeType })));
    } catch (error) { onError(error); }
  }
  const incoming=useContext(IncomingShare);
  const shareKey=typeof target==="string"?"session:"+target:target&&"draftId" in target?"draft:"+target.draftId:target&&"projectId" in target&&target.projectId?"project:"+target.projectId:undefined;
  const [delivery,setDelivery]=useState<{text:string;images:Attachment[];key:string}>();
  useEffect(()=>{
    if(!incoming||!target||shareKey!==incoming.key||processing.current||admitting.current||!incoming.claim())return;
    const job=incoming;
    const receive=async()=>{
      lock(true);
      try{
        const result=await api.shareImport(job.owner,target,job.ids,job.expand);
        if(!mounted.current||activeTarget.current!==targetKey)return;
        const before=attached.current.length;
        if(result.images.length){
          await attach(result.images.map(i=>new File([i.bytes as BlobPart],i.name,{type:i.mimeType})));
          if(!mounted.current||activeTarget.current!==targetKey||attached.current.length!==before+result.images.length)return;
        }
        const existing=latestDraft.current;
        const files=formatShare(result.paths,result.quotes);
        const text=[existing,job.instruction,files].filter(Boolean).join("\n\n");
        if(!setDraft(text))return;
        if(job.send&&welcome&&!existing&&!before&&!refs.current.length&&job.instruction)
          setDelivery({text,images:attached.current,key:job.key});
        else input.current?.focus();
      }finally{if(mounted.current)lock(false);}
    };
    void prepare(receive(),true);
  },[incoming,shareKey,preparing,locked]);
  useEffect(()=>{
    if(!delivery||preparing||locked)return;
    setDelivery(undefined);
    if(delivery.key===shareKey&&delivery.text===draft&&delivery.images===attachments&&!references.length&&canSend&&!importing)send();
    else onError(Error("没有自动发出：收到的文件已放进输入框，请核对后再发送。"));
  },[delivery,preparing,locked]);
  async function importOutside() {
    setImporting(true);
    try {
      if (!target) throw new Error("先选择文件夹");
      const copied = await api.importToWorkspace(target, outside);
      if (!mounted.current || activeTarget.current !== targetKey) return;
      setOutside([]);
      insert(formatPaths(copied), true, copied);
    } catch (error) { onError(error); }
    finally { if (mounted.current) setImporting(false); }
  }
  // Issue #88: a waiting image opened large before sending, the others a click or an arrow key away.
  const [viewing, setViewing] = useState<string | null>(null);
  const viewable = attachments.filter(a => a.preview);
  const viewed = viewable.findIndex(a => a.id === viewing);
  return <>{viewed >= 0 && <ImageViewer images={viewable} index={viewed} onIndex={i => setViewing(viewable[i].id)} onClose={() => { setViewing(null); input.current?.focus(); }}
      onRemove={a => { const rest = viewable.filter(x => x !== a); setViewing(rest[Math.min(viewed, rest.length - 1)]?.id ?? null); setAttachments(attached.current.filter(x => x !== a)); }} />}
    {!!view.aux?.nextQueue?.length && view.meta?.localId && <NextQueue queue={view.aux.nextQueue} paused={!!view.aux.nextPaused} localId={view.meta.localId} onError={onError}
      waiting={view.aux.queueAhead !== undefined || !!view.aux.retrieving} canInsert={busy ? canQueue : view.live && view.status === "ready"}
      onWithdraw={(text, images,token) => { restoreMessage(text,images,token); input.current?.focus(); }} />}
    <div className={`composer ${dragging ? "dragging" : ""}`}
    onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); if (!reconnecting) { e.dataTransfer.dropEffect = "copy"; setDragging(true); } } }}
    onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
    onDrop={(e) => { e.preventDefault(); setDragging(false); if (!reconnecting&&!admitting.current) void prepare(drop(Array.from(e.dataTransfer.files))); }}>
    {outside.length > 0 && <div className="import-bar" data-testid="import-bar" role="status">
      <span title={outside.join("\n")}>{target && typeof target !== "string" && "draftId" in target
        ? `把 ${outside.length === 1 ? outside[0].split(/[\\/]/).pop() : `${outside.length} 个文件`}复制到这个对话？`
        : `${outside.length === 1 ? outside[0].split(/[\\/]/).pop() : `${outside.length} 个文件`}不在当前文件夹里，复制进来？`}</span>
      <button className="link" data-testid="import-confirm" disabled={importing} onClick={() => void prepare(importOutside(),true)}>{importing ? "正在复制…" : target && typeof target !== "string" && "draftId" in target ? "复制到此对话" : "复制到文件夹"}</button>
      <button className="link muted" data-testid="import-cancel" disabled={importing} onClick={() => setOutside([])}>取消</button>
    </div>}
    {slashQuery !== null && <div className="file-picker command-picker" id="slash-command-options" role="listbox" aria-label="命令" data-testid="command-picker">
      <div className="file-picker-label">命令 <span>↑↓ 选择 · Enter 或 Tab 填入 · Esc 关闭</span></div>
      {commandMatches.length ? commandMatches.map((c, i) => <button key={`${c.local ? "local:" : ""}${c.name}`} id={`command-option-${i}`} role="option" aria-selected={i === selection} className={i === selection ? "selected" : ""}
        onMouseDown={(e) => e.preventDefault()} onClick={() => chooseCommand(c.name)} title={c.description}>
        <span className="command-name">/{c.name}</span>{c.local ? <span className="command-local">本机技能</span> : c.argumentHint && <span className="command-hint">{c.argumentHint}</span>}
        {c.description && <span className="command-description">{c.description}</span>}
      </button>) : <div className="empty">没有匹配的命令</div>}
    </div>}
    {query !== null && <div className="file-picker" id="workspace-file-options" role="listbox" aria-label="文件夹里的文件">
      <div className="file-picker-label">引用文件 <span>↑↓ 选择 · Enter 插入 · Esc 关闭</span></div>
      {matches.length ? matches.map((path, i) => <button key={path} id={`file-option-${i}`} role="option" aria-selected={i === selection} className={i === selection ? "selected" : ""} onMouseDown={(e) => e.preventDefault()} onClick={() => insert(path)}>{path}</button>) : <div className="empty">没有匹配的文件</div>}
    </div>}
    {attachments.length > 0 && <div className="composer-attachments" data-testid="composer-attachments">
      {attachments.map((a, i) => <div key={a.id} className="attachment" title={`${attachmentLabel(a)}${a.preview ? "\n点击放大" : ""}`}>
        {a.preview ? <button className="attachment-open" data-testid="attachment-open" aria-label={`放大查看第 ${i + 1} 张图片`} onClick={() => setViewing(a.id)}><img src={a.preview} alt="" /></button>
          : <span className="attachment-kind">{a.meta.mimeType.replace(/^image\//, "").toUpperCase()}</span>}
        <button className="attachment-remove" aria-label="移除图片" title="移除" onClick={() => setAttachments(attachments.filter((x) => x !== a))}>×</button>
      </div>)}
    </div>}
    <SessionReferences links={references} onError={onError}
      remove={link => { if (!admitting.current) setDraft(draft, references.filter(l => l !== link)); }} />
    {!!pendingLinks.length && <button className="link" disabled={locked} onClick={() =>
      attachReferences(pendingLinks, draft.split("\n").filter(line => !pendingLinks.includes(line.trim())).join("\n"))}>
      将 {pendingLinks.length} 个链接作为会话引用（允许本轮读取）</button>}
    <div className="composer-line">
    <button className="icon-button attach-button" popoverTarget={welcome && !target ? undefined : "attachment-menu"} onClick={welcome && !target ? onEnvironment : undefined}
      title={welcome && !target ? "先选择文件夹" : "添加文件或图片"} aria-label={welcome && !target ? "先选择文件夹" : "添加文件或图片"} disabled={reconnecting||locked}><Icon name="plus" /></button>
    <div popover="auto" className="header-menu" id="attachment-menu" ref={attachMenu}>
      {!welcome && <button onClick={() => {
        attachMenu.current?.hidePopover();
        const pos = input.current?.selectionStart ?? draft.length;
        const before = draft.slice(0, pos);
        const prefix = /\S$/.test(before) ? " @" : "@";
        setDraft(before + prefix + draft.slice(input.current?.selectionEnd ?? pos)); setCaret(pos + prefix.length); setDismissed(false);
        requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(pos + prefix.length, pos + prefix.length); });
      }}>引用文件夹里的文件</button>}
      <button onClick={() => { attachMenu.current?.hidePopover(); imagePicker.current?.click(); }}>附加图片…</button>
      <button data-testid="attach-files" disabled={importing} onClick={() => { attachMenu.current?.hidePopover(); void prepare(pickFiles(),true); }}>添加文件…</button>
    </div>
    <input hidden ref={imagePicker} type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" onChange={e => {
      const selected = Array.from(e.target.files ?? []); e.target.value = ""; void prepare(attach(selected));
    }} />
    <textarea ref={input} data-testid="composer-input" aria-label="发送消息" value={draft} readOnly={locked} disabled={reconnecting} placeholder={suggestion ?? (welcome ? "描述任务或提出问题…" : reconnecting ? "重新连接中… 草稿已保留" : timing ? (canQueue ? `Enter 排到下一轮 · ${shortcutLabel}Enter 插入本轮` : "Enter 排到下一轮发送") : canQueue ? "补充一句… Claude 会在下一步读到" : view.status === "ready" || busy || view.autoResuming || view.resumeOnSend ? "回复 Claude… 输入 @ 引用文件" : "正在连接…")} rows={1}
      aria-controls={slashQuery !== null ? "slash-command-options" : query !== null ? "workspace-file-options" : undefined}
      aria-activedescendant={slashQuery !== null && commandMatches.length ? `command-option-${selection}` : query !== null && matches.length ? `file-option-${selection}` : undefined}
      onChange={(e) => { if(!setDraft(e.target.value))return; setCaret(e.target.selectionStart); setDismissed(false); setSlashDismissed(false); }}
      onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
      onPaste={(e) => {
        if (reconnecting||admitting.current) return;
        const link = e.clipboardData.getData?.("text/plain")?.trim() ?? "";
        if (!e.clipboardData.files.length && parseSessionLink(link)) {
          e.preventDefault();
          attachReferences([link]);
          return;
        }
        // Files copied in Finder or Explorer behave like dropped ones; pasted pictures are attached as before.
        const pasted = pastedFiles(e.clipboardData, (file) => api.droppedFilePath(file));
        if (!pasted.images.length && !pasted.files.length) return;
        e.preventDefault();
        void prepare(attach(pasted.images));
        if (pasted.files.length) void prepare(drop(pasted.files));
      }}
      onKeyDown={(e) => {
        if (admitting.current||e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (suggestion && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey &&
            (e.key === "Tab" || e.key === "ArrowRight" && e.currentTarget.selectionEnd === draft.length)) {
          e.preventDefault();
          setDraft(suggestion);
          return;
        }
        if (slashQuery !== null) {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setSlashDismissed(true); return; }
          if (commandMatches.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); setSelection((s) => (s + (e.key === "ArrowUp" ? -1 : 1) + commandMatches.length) % commandMatches.length); return; }
          if (commandMatches.length && (e.key === "Tab" || e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); chooseCommand(commandMatches[Math.min(selection, commandMatches.length - 1)].name); return; }
        }
        if (query !== null) {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setDismissed(true); return; }
          if (matches.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); setSelection((s) => (s + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length); return; }
          if (matches.length && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); insert(matches[Math.min(selection, matches.length - 1)]); return; }
        }
        if (e.key === "ArrowUp" && !draft) {
          const last = view.items.findLast((i) => i.kind === "user");
          if (last?.kind === "user") { e.preventDefault(); setDraft(last.text); }
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const insert = windows ? e.ctrlKey && !e.metaKey : e.metaKey && !e.ctrlKey;
          send(timing && !insert ? "next" : "now");
        }
      }} />
      {busy ? <div className="composer-actions">
          {timing ? canQueueNext && <button className="send" data-testid="send" onClick={() => send("next")} title={`排队，这一轮结束后发送（Enter）${canQueue ? ` · ${shortcutLabel}Enter 直接插入本轮` : ""}`} aria-label="排队发送"><Icon name="up" /></button>
            : canSend && <button className="send" data-testid="send" onClick={() => send()} title="发送，Claude 会在下一步读到（Enter）" aria-label="发送"><Icon name="up" /></button>}
          <button className="stop" data-testid="interrupt" onClick={() => api.interrupt().catch(onError)} title="停止（Esc）" aria-label="停止"><Icon name="stop" /></button>
        </div>
        : canContinue ? <button className="send continue" data-testid="continue" onClick={onContinue} title="接着做：先检查停下时正在执行的命令有没有生效">继续</button>
        : <button className="send" data-testid="send" disabled={!canSend || importing} onClick={() => send()} title="发送（Enter）" aria-label="发送"><Icon name="up" /></button>}
    </div>
    {dragging && <div className="drop-hint">松开以引用文件夹里的文件{view.aux?.images ? "，或添加图片" : ""}</div>}
  </div>
      <div className="composer-options">
        {environment}
        {window.heyPlugins && <div className="composer-plugins"><Suspense fallback={null}>{!welcome && <KeepWarmButton view={view} onError={onError} />}<PluginStatus /></Suspense></div>}
        {(welcome || view.live) && view.aux?.model?.canSwitch ? <ModelMenu owner={owner ?? view.meta?.connectionId} onChoose={onModel} state={view.aux.model} ready={view.status === "ready" && view.aux?.queueAhead === undefined} onError={onError} />
          : <span className="composer-model" title={view.meta?.model}>{modelLabel(view.meta?.model || "默认模型")}</span>}
        <ModeMenu mode={mode} onMode={onMode} scheduled={!!view.meta?.taskId} nativeAuto={view.aux?.nativeAuto} />
        {(view.aux?.memory || view.aux?.context || view.aux?.subscription) && <ContextMeter memory={view.aux?.memory} subscription={view.aux?.subscription} context={view.aux?.context} welcome={welcome} canCompact={view.live && view.aux?.canCompact === true} ready={view.status === "ready" && view.aux?.queueAhead === undefined} onError={onError} />}
      </div>
  </>;
}

/**
 * Issue #93: messages waiting for the next turn, as a tray on top of the composer (like Codex's queued follow-ups).
 * Each can go into the running turn now, back into the box to edit, or away.
 */
function NextQueue({ queue, paused, localId, waiting, canInsert, onWithdraw, onError }: {
  queue: NonNullable<SessionAux["nextQueue"]>; paused: boolean; localId: string; waiting: boolean; canInsert: boolean; onError: (e: unknown) => void;
  onWithdraw: (text: string, images: Uint8Array[],token?:string) => void;
}) {
  const take = (id: string, back: boolean) => void api.withdrawNext(localId, id,back).then(r => { if (r && back) onWithdraw(r.text, r.images,r.recovery); }).catch(onError);
  return <div className="next-queue" data-testid="next-queue" role="region" aria-label="排队到下一轮的消息">
    <div className="next-queue-head"><span>{paused ? "队列已暂停，消息暂时不会发送" : `排队中 · ${queue.length} 条，这一轮结束后依次发送`}</span>
      {paused && <><button className="link" data-testid="next-resume" onClick={() => void api.resumeNext(localId).catch(onError)}>继续发送</button>
        <button className="link muted" data-testid="next-clear" onClick={() => void api.clearNext(localId).catch(onError)}>清空</button></>}</div>
    {queue.map(q => <div className="next-queue-item" key={q.id}>
      <Icon name="clock" size={13} />
      <span className="next-queue-text" title={q.text}>{q.text.split("\n")[0] || "（图片）"}</span>
      {q.images > 0 && <span className="next-queue-images">{q.images} 张图</span>}
      <span className="next-queue-actions">
        <button className="link" data-testid="next-insert" disabled={waiting || !canInsert} title={waiting ? "请先等待已提交的消息发出，或将它取消" : canInsert ? "现在插入正在进行的这一轮，Claude 在下一步读到" : "这个服务器不支持在运行中补充消息，请升级服务器"}
          onClick={() => void api.insertNext(localId, q.id).catch(onError)}>插入本轮</button>
        <button className="link muted" data-testid="next-withdraw" title="放回输入框修改" onClick={() => take(q.id, true)}>编辑</button>
        <button className="next-queue-delete" data-testid="next-delete" aria-label="删除这条排队的消息" title="删除" onClick={() => take(q.id, false)}>×</button>
      </span>
    </div>)}
  </div>;
}

const attachmentLabel = (a: Attachment) => `${a.meta.mimeType}${a.meta.width ? ` · ${a.meta.width}×${a.meta.height}` : ""}${a.shrunkFrom ? ` · 已从 ${MIB(a.shrunkFrom)} 压缩到 ${MIB(a.meta.bytes)}` : ` · ${MIB(a.meta.bytes)}`}`;

/** Issue #88: the composer's images, one at a time and large. Esc closes; ← and → go to the previous and next one. */
function ImageViewer({ images, index, onIndex, onClose, onRemove }: {
  images: Attachment[]; index: number; onIndex: (i: number) => void; onClose: () => void; onRemove: (a: Attachment) => void;
}) {
  const image = images[index];
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { root.current?.focus(); }, []);
  const go = (step: number) => onIndex((index + step + images.length) % images.length);
  return <div className="overlay image-viewer" ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label="查看待发送的图片" data-testid="image-viewer"
    onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
    onKeyDown={e => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (images.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); go(e.key === "ArrowLeft" ? -1 : 1); }
    }}>
    <figure>
      <img src={image.preview} alt={`待发送的第 ${index + 1} 张图片`} />
      <figcaption>
        <span>{images.length > 1 ? `${index + 1} / ${images.length} · ` : ""}{attachmentLabel(image)}</span>
        <span className="spacer" />
        <button className="link danger-link" data-testid="image-viewer-remove" onClick={() => onRemove(image)}>移除这张</button>
        <button className="link" onClick={onClose}>关闭</button>
      </figcaption>
    </figure>
    {images.length > 1 && <>
      <button className="image-viewer-nav prev" aria-label="上一张" onClick={() => go(-1)}>‹</button>
      <button className="image-viewer-nav next" aria-label="下一张" onClick={() => go(1)}>›</button>
    </>}
  </div>;
}

function ModeMenu({ mode, onMode, scheduled, nativeAuto }: { mode: Mode; onMode: (m: Mode) => void; scheduled: boolean; nativeAuto?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const label = (id: Mode) => MODES.find((m) => m.id === id)?.label;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const blur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [open]);
  return <div className="mode-switch mode-dropdown" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } }}>
    <button className={`mode-trigger${mode === "bypass" ? " bypass" : ""}`} data-testid="mode-menu" aria-label="审批模式" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{label(mode)} <span>⌄</span></button>
    {open && <div className="mode-options" role="menu" aria-label="审批模式">
      {MODES.map((m) => <button key={m.id} role="menuitemradio" aria-checked={mode === m.id} className={`${mode === m.id ? "on" : ""}${m.id === "bypass" ? " bypass" : ""}`} data-testid={`mode-${m.id}`} disabled={scheduled && m.id === "plan"}
        title={m.id === "auto" && nativeAuto && !scheduled ? "由 Claude Code 判断风险，也可能读写这个文件夹以外的文件" : undefined}
        onClick={() => { setOpen(false); if (m.id === "bypass" && mode !== "bypass" && !window.confirm(BYPASS_CONFIRM)) return; onMode(m.id); }}>
        <span>{label(m.id)}{mode === m.id && <Icon name="check" size={13} />}</span><small>{scheduled && m.id === "plan" ? "定时任务不能使用计划模式" : m.hint}</small>
      </button>)}
    </div>}
  </div>;
}

/** Closes a popover on an outside click; Escape is handled by its own keydown. */
function useOutsideClose(open: boolean, setOpen: (open: boolean) => void) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const blur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [open]);
  return root;
}

function modelLabel(id: string) {
  const version = /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)$/i.exec(id);
  if (!version) return id;
  const family = version[1];
  return `${family[0].toUpperCase()}${family.slice(1)} ${version[2]}.${version[3]}`;
}

const ALL_EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Issue #18: model and effort between turns. The list is Claude Code's built-in one; a third-party gateway may not
 * serve every entry, so a typed model ID is always allowed and the current one stays selectable.
 */
function ModelMenu({ owner, state, ready, onError, onChoose }: { owner?: string; onChoose?: (c: { model?: string; effort?: EffortLevel | null }) => void; state: NonNullable<SessionAux["model"]>; ready: boolean; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  // E11: typing a model ID is one step further, behind “其他型号…”.
  const [typing, setTyping] = useState(false);
  useEffect(() => { if (!open) setTyping(false); }, [open]);
  const root = useOutsideClose(open, setOpen);
  // The session's own list first; otherwise the list this server reported last time (kept by the main process).
  const [fallback, setFallback] = useState<ModelChoice[]>([]);
  useEffect(() => {
    if (!open || state.models?.length || !owner || !api.availableModels) return;
    let active = true;
    void api.availableModels(owner).then((r) => { if (active) setFallback(r.models); }).catch(() => {});
    return () => { active = false; };
  }, [open, owner, state.models?.length]);
  const models = state.models?.length ? state.models : fallback;
  const known = models.find((m) => m.id === state.model) ?? models.find((m) => m.resolved === state.model);
  const efforts = known?.efforts?.length ? known.efforts : ALL_EFFORTS;
  const choose = (choice: { model?: string; effort?: EffortLevel | null }) => { setOpen(false); if (onChoose) onChoose(choice); else void api.setModel(choice).catch(onError); };
  // Always a real level: what was asked for, or the default (high), moved to the nearest one this model offers.
  const effort = concreteEffort(state.effort, efforts);
  const label = `${modelLabel(known && known.id !== state.model ? state.model : known?.name ?? state.model)} · 强度 ${effortName(effort)}`;
  return <div className="mode-switch mode-dropdown model-dropdown" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } }}>
    <button className="mode-trigger model-trigger" data-testid="model-menu" aria-label="模型和推理强度" aria-haspopup="menu" aria-expanded={open} disabled={!ready}
      title={ready ? state.model : "这一轮结束后才能切换模型"} onClick={() => setOpen(!open)}>{label} <span>⌄</span></button>
    {open && <div className="mode-options model-options" role="menu" aria-label="模型">
      <div className="menu-label">模型</div>
      {!known && <button role="menuitemradio" aria-checked className="on" onClick={() => setOpen(false)}><span>{state.model}<Icon name="check" size={13} /></span><small>{state.model === "默认模型" ? "由服务器决定" : "当前型号（不在列表里）"}</small></button>}
      {models.map((m) => <button key={m.id} role="menuitemradio" aria-checked={m === known} className={m === known ? "on" : ""} onClick={() => choose({ model: m.id })}>
        <span>{m.name}{m === known && <Icon name="check" size={13} />}</span><small>{m.resolved && m.resolved !== m.id ? `${m.id} → ${m.resolved}` : m.id}</small>
      </button>)}
      {typing ? <form className="model-typed" onSubmit={(e) => { e.preventDefault(); const id = typed.trim(); if (id) { setTyped(""); choose({ model: id }); } }}>
        <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="型号名，例如网关里的名字" aria-label="手填型号" spellCheck={false} />
        <button type="submit" disabled={!typed.trim()}>使用</button>
      </form> : <button role="menuitem" className="model-other" data-testid="model-other" onClick={() => setTyping(true)}><span>其他型号…</span></button>}
      <div className="menu-label">推理强度</div>
      <div className="effort-row" role="group" aria-label="推理强度">
        {efforts.map((level) => <button key={level} role="menuitemradio" aria-checked={effort === level}
          className={effort === level ? "on" : ""} onClick={() => choose({ effort: level })}>{effortName(level)}</button>)}
      </div>
      <p className="menu-hint">换模型后，下一轮要把整段对话重新读一遍，会多花一些。</p>
    </div>}
  </div>;
}

/** Issue #18: how full the context window is; turns amber, then red, as automatic compaction gets close. */
function ContextMeter({ memory, context, subscription, welcome, canCompact, ready, onError }: { memory?: SessionAux["memory"]; context?: SessionAux["context"]; subscription?: SessionAux["subscription"]; welcome?: boolean; canCompact: boolean; ready: boolean; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const root = useOutsideClose(open, setOpen);
  const [hover, setHover] = useState(false);
  const meter = context ? contextMeter(context) : { percent: 0, level: "ok", title: welcome ? "新会话上下文 0%" : "本会话上下文暂无数据" };
  const { rate, plan } = subscription ?? {};
  const level = rate?.status === "rejected" ? "high" : rate?.status === "allowed_warning" && meter.level !== "high" ? "warn" : meter.level;
  const time = (at: number) => new Date(at).toLocaleString("zh-CN", { weekday: "short", hour: "2-digit", minute: "2-digit" });

  return <div className="context-meter-wrap" ref={root} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onKeyDown={(e) => { if (e.key === "Escape" && (open || hover)) { e.stopPropagation(); setOpen(false); setHover(false); } }}>
    <button className={`context-meter ${level}`} data-testid="context-meter" aria-label={meter.title} aria-expanded={open || hover} onClick={() => { setHover(false); setOpen(!open); }}>
      <span className="context-ring" style={{ ["--used" as string]: `${context ? meter.percent : Math.max(0, ...(plan?.windows.map(w => w.percent) ?? []))}%` }} aria-hidden="true" /><span className="sr-only">{meter.percent}%</span>
    </button>
    {(open || hover) && <div className="context-popover" role="dialog" aria-label="上下文">
      <p>{meter.title}</p>
      {memory && <p>服务器内存 {(memory.used / 1024 ** 3).toFixed(1)} / {(memory.limit / 1024 ** 3).toFixed(1)} GB</p>}
      {subscription && <section className="quota-details"><strong>订阅用量</strong>
        {plan?.windows.map(w => <div key={w.label}><span>{w.label}</span><b>{Math.round(w.percent)}%</b>
          {w.resetsAt !== undefined && <small>{time(w.resetsAt)} 重置</small>}</div>)}
        {plan?.overage && <div><span>超额用量</span><b>{!plan.overage.enabled ? "未启用" : plan.overage.percent === undefined ? "已启用" : Math.round(plan.overage.percent) + "%"}</b>
          {plan.overage.usedCredits !== undefined && <small>{plan.overage.usedCredits} / {plan.overage.monthlyLimit ?? "—"} 积分</small>}</div>}
        {plan && !plan.available && <small>订阅额度暂不可用</small>}
        {rate?.status === "allowed_warning" && <p className="quota-warning">接近额度上限</p>}
        {rate?.status === "rejected" && <p>额度已用完，{rate.resetsAt ? time(rate.resetsAt) + " 恢复" : "恢复时间待服务器更新"}</p>}
        {plan && <small>获取于 {new Date(plan.fetchedAt).toLocaleString("zh-CN")}</small>}
      </section>}
      {canCompact && <>
        <button className="secondary" data-testid="compact" disabled={!ready} onClick={() => { setOpen(false); void api.compact().catch(onError); }}>立即压缩</button>
        <small>压缩会把之前的对话总结成摘要，腾出空间；之后 Claude 只记得摘要里的内容。{ready ? "" : "这一轮结束后可用。"}</small>
      </>}
    </div>}
  </div>;
}
