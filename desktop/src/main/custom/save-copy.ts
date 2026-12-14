import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { assertAllowedPath, canonicalPath } from "../../../../src/client/workspace-safety";
import { credentialPathReason } from "../../../../src/client/credential-paths";
import { assertExternalSource } from "./chat-workspaces";

// The destination comes only from a native picker. The UI never chooses an arbitrary absolute source.
export async function saveCopy(source: string, destination: string, userData:string, roots:readonly string[]) {
  assertAllowedPath(source,{userData});
  assertAllowedPath(destination,{userData});
  assertExternalSource(destination,roots);
  const dest = path.join(canonicalPath(path.dirname(destination)),path.basename(destination));
  if (credentialPathReason(dest) || credentialPathReason(source) || /[\\/](?:\.ssh|\.aws|\.gnupg|\.config|\.heyclaude|\.claude|\.codex)(?:[\\/]|$)/i.test(dest))
    throw new Error("请另选普通文件夹");
  const src = await fs.lstat(source,{bigint:true});
  if (!src.isFile() || src.nlink !== 1n) throw new Error("只可另存单独的普通文件");
  const input = await fs.open(source,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const same = async () => {
      const now = await input.stat({bigint:true});
      if (now.dev !== src.dev || now.ino !== src.ino || now.ctimeNs !== src.ctimeNs || !now.isFile()) throw new Error("原文件已变化");
    };
    await same();
    assertAllowedPath(dest,{userData});
    assertExternalSource(dest,roots);
    const output = await fs.open(dest,"wx",0o600).catch(error => {
      if (error.code === "EEXIST") throw new Error("已存在同名文件，请选择新文件名");
      throw error;
    });
    try {
      const buf = Buffer.alloc(256*1024);
      for (let remaining = Number(src.size); remaining > 0;) {
        const {bytesRead} = await input.read(buf,0,Math.min(remaining,buf.length),null);
        if (!bytesRead) throw new Error("原文件读取不完整");
        await output.writeFile(buf.subarray(0,bytesRead));
        remaining -= bytesRead;
      }
      await same();
      await output.sync();
    } catch (error) {
      // Remove only the just-created file, never a replacement.
      const own = await output.stat({bigint:true});
      const entry = await fs.lstat(dest,{bigint:true}).catch(()=>undefined);
      if (entry && entry.dev === own.dev && entry.ino === own.ino) await fs.unlink(dest).catch(()=>{});
      throw error;
    } finally { await output.close(); }
    return dest;
  } finally { await input.close(); }
}
