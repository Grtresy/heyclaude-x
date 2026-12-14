/** Also serialized into the document worker. Don't cut an all-or-nothing identifier. */
export function projectLabel(input:string,limit:number) {
  const a=Array.from(input);
  if(a.length<=limit)return input;
  const isWord=(c:string)=>/[a-z0-9_\-‐‑‒–—−]/i.test(c.normalize("NFKC"));
  let left=Math.floor(limit/3),right=a.length-(limit-1-left);
  while(left>0&&isWord(a[left-1])&&isWord(a[left]))left--;
  while(right<a.length&&isWord(a[right-1])&&isWord(a[right]))right++;
  return a.slice(0,left).join("")+"…"+a.slice(right).join("");
}
