import { useEffect, useState } from "react";

function Reference({ link, remove, onError }: {
  link: string; remove?: () => void; onError: (error: unknown) => void;
}) {
  const [title, setTitle] = useState("会话引用");
  useEffect(() => {
    let current = true;
    void window.heyclaude.sessionReference(link).then(({ title, name }) => {
      if (current) setTitle(`${title} · ${name}`);
    }, () => { if (current) setTitle("会话已失效或不可用"); });
    return () => { current = false; };
  }, [link]);
  return <span className="session-reference" title={title + "\n" + link}>
    <button type="button" onClick={() => void window.heyclaude.openReference(link).catch(onError)}>↗ {title}</button>
    {remove && <button type="button" aria-label="移除会话引用" onClick={remove}>×</button>}
  </span>;
}

export function SessionReferences({ links, remove, onError }: {
  links: string[]; remove?: (link: string) => void; onError: (error: unknown) => void;
}) {
  if (!links.length) return null;
  return <div className="session-references">
    {links.map(link => <Reference key={link} link={link} remove={remove && (() => remove(link))} onError={onError} />)}
    {remove && <small>发送后允许本轮读取对话文字，跨服务器需确认</small>}
  </div>;
}
