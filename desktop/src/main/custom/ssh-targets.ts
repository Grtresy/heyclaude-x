import {createHash} from "node:crypto";
import type {Connection,Settings,SshConnection,SavedSession} from "../../shared/types";
import {readSshConfig,sshHostKey} from "../remote/ssh-config";

const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
type Config=Awaited<ReturnType<typeof readSshConfig>>;
const changed=()=>new Error("SSH 目标已变化，请核对主机、账号和端口后重新打开。原许可不会自动转移。");

/** Synchronous reads for the grant and scheduler guards. Only the main process publishes snapshots. */
export class SshTargets {
  private lines?:Config;
  private pending=Promise.resolve();
  private legacy=new Map<string,string>();
  constructor(private profiles:()=>Connection[],private moved:(ids:string[])=>void,
    private read:()=>Promise<Config>=()=>readSshConfig()){}

  refresh(){
    const task=this.pending.then(async()=>{
      const next=await this.read();
      const prior=this.lines;
      this.lines=next;
      if(!prior)return;
      const ids=this.profiles().flatMap(p=>p.kind==="ssh"&&
        sshHostKey(p.host,prior)!==sshHostKey(p.host,next)?[p.id]:[]);
      if(ids.length){
        this.legacy.clear();
        this.moved(ids);
      }
    });
    this.pending=task.catch(()=>{});
    return task;
  }
  key(host:string) {
    if(!this.lines)throw new Error("尚未核对 SSH 配置");
    return sshHostKey(host,this.lines);
  }
  bind<T extends Connection>(p:T):T {
    return p.kind==="ssh"?{...p,sshTarget:digest(this.key(p.host))}:p;
  }
  settings(s:Settings):Settings {
    return {...s,connections:s.connections?.map(c=>this.bind(c))};
  }
  /** Check a snapshot captured before an await. Never trust the target on a settings patch. */
  verify(p:SshConnection,key=this.key(p.host)) {
    if(key!==this.key(p.host)||p.sshTarget!==digest(key))throw changed();
    return key;
  }
  label(p:Connection) {
    if(p.kind==="direct")return p.serverUrl;
    const [user,host,port]=JSON.parse(this.verify(p));
    return p.host+" → "+user+"@"+(host.includes(":")?"["+host+"]":host)+":"+port;
  }
  private legacyKey(p:SshConnection,s:SavedSession) {
    return digest(JSON.stringify([p.id,s.meta.id,s.resume?.sessionId,s.resume?.secret]));
  }
  private standaloneLegacy(s:SavedSession) {
    return !s.meta.sshTarget&&!s.meta.memoryIdentity&&!s.meta.workspaceId&&!s.meta.projectId&&!!s.resume;
  }
  needsReview(p:Connection,s:SavedSession) {
    return p.kind==="ssh"&&this.standaloneLegacy(s)&&
      this.legacy.get(this.legacyKey(p,s))!==p.sshTarget;
  }
  approveLegacy(p:SshConnection,s:SavedSession) {
    this.verify(p);
    if(!this.needsReview(p,s))throw changed();
    this.legacy.set(this.legacyKey(p,s),p.sshTarget!);
  }
  verifySaved(p:Connection,s:SavedSession) {
    if(p.kind!=="ssh")return;
    this.verify(p);
    if(s.meta.sshTarget===p.sshTarget)return;
    if(this.standaloneLegacy(s)&&
        this.legacy.get(this.legacyKey(p,s))===p.sshTarget)return;
    throw changed();
  }
}
