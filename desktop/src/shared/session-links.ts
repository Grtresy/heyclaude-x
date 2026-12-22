const address = /^heyclaude:\/\/sessions\/([a-zA-Z0-9_-]{8,64})\?hostId=([a-zA-Z0-9_-]{1,80})$/;
export function parseSessionLink(value: unknown) {
  const match = typeof value === "string" && address.exec(value);
  return match ? { id: match[1], owner: match[2] } : undefined;
}
export function sessionLink(id: string, owner: string) {
  const link = `heyclaude://sessions/${id}?hostId=${owner}`;
  if (!parseSessionLink(link)) throw Error("会话地址不可用");
  return link;
}
export function sessionLinks(text: string) {
  return [...new Set(text.split("\n").map(line => line.trim()).filter(line => parseSessionLink(line)))].slice(0, 8);
}
