export const temporary=/这次|下次|本次|本轮|今天|明天|仅(?:限|此)|临时|当前|这回|这个|本项目|特例|先暂|此次|这条|这份|这道|这段|\b(?:this|today|temporar\w*|only once|just now)\b/iu;
export const stable=/以后|今后|一直|习惯|所有|每次|通常|默认|一般|长期|平时|一贯|偏好|喜欢|总是|\b(?:always|prefer|usually|default|every time|from now on)\b/iu;
// A global statement can cross servers. Restrict the first version to abstract communication settings.
// Never try to redact an arbitrary project note into an ostensibly safe global preference.
export const communication=/回答|回复|交流|语言|称呼|语气|文风|风格|中文|汉语|英文|英语|俄语|日语|法语|德语|双语|简体|繁体|简洁|简短|简明|详细|精简|要点|结论|摘要|分点|分段|标题|列表|表格|例子|示例|解释|说明|格式|来源|依据|引用|重音|译文|原文|翻译|标点|单位|排版|\b(?:markdown|english|chinese|brief|concise|language|style|summary|bullets?|answer|reply|respond|table|examples?|sources?)\b/iu;
const words=new Set((
  "我 本人 用户 用户要求 以后 今后 请 请你 请您 希望 希望你 希望您 喜欢 偏好 习惯 日常 平时 默认 一般 通常 每次 总是 长期 一直 始终 尽量 优先 需要 使用 采用 保持 用 以 在 时 的 是 给 给出 提供 "+
  "包括 并 并且 或 和 与 以及 和我 对我 向我 各种 时候 对 如果 如 有 必要 可以 只 不 少 多 更 避免 不要 不用 无需 太 过于 略微 稍 稍微 地 把 将 用于 进行 "+
  "一点 一些 即可 就行 就好 些 点 字 以内 先 再 后 最后 然后 开头 结尾 放在 前面 后面 补充 写 说 看 附 附上 带 带上 加 加上 标 标出 标注 说明 展开 列 列出 回答 回复 答复 交流 沟通 使用 语言 措辞 行文 语气 文风 风格 表达 "+
  "简体 繁体 中文 汉语 英文 英语 俄语 俄文 日语 法语 德语 西班牙语 双语 中英 中俄 对照 保留 原文 译文 翻译 注音 重音 音标 单词 术语 专业 词汇 解释 "+
  "简洁 简短 简要 简明 详细 具体 直接 清楚 清晰 精简 正式 自然 友好 礼貌 客观 严谨 口语 口语化 书面 书面语 通俗 通俗易懂 简单 长篇 大段 冗长 长句 短句 "+
  "分点 分条 分段 按 条理 要点 重点 核心 关键 结论 结果 原因 摘要 总结 建议 依据 限制 条件 引用 来源 出处 参考 参考文献 链接 例子 示例 举例 比较 对比 时 细节 操作步骤 步骤 "+
  "标题 小标题 编号 列表 表格 纯文本 加粗 结构 清单 格式 排版 标点 单位 公制 换行 表情 符号 "+
  "a i my it be briefly just only prefer like always usually by default every time from now on please in use using keep start with first then and the to for at of short clear simple detailed concise brief "+
  "style tone friendly formal polite language simplified traditional english chinese russian japanese german french reply replies answer answers responses respond include give provide avoid no "+
  "summary conclusion conclusions key points details examples example citations reference references source sources links tables table lists list bullet bullets numbered markdown plain text emoji"
).split(/\s+/));
const withStyleReference=new Set([...words,"这种格式","这种风格","这种回复格式","这种回答方式"]);
const described=/(?:简体|繁体|中文|汉语|英语|英文|俄语|日语|法语|德语|简洁|详细|简短|分点|分条|分段|表格|列表|加粗|书面语|双语|纯文本|markdown)/iu;
export function abstractOnly(text:string){
  // Complete word coverage, not substring replacement. No project-specific nouns even after a valid prefix.
  // An anaphoric phrase is meaningful across projects only with an explicit
  // style in the same statement. Never remove the unrecognized parts of a note.
  const wordsInContext=described.test(text)?withStyleReference:words;
  return text.toLowerCase().replace(/[a-z]+/g," $& ").split(/[\s,。.:;!、‘’“”()]+/u).every(part=>{
    if(!part||wordsInContext.has(part))return true;
    if(/[a-z]/.test(part))return false;
    const ok=new Set([0]);
    for(let i=1;i<=part.length;i++)
      for(let j=Math.max(0,i-6);j<i;j++)if(ok.has(j)&&wordsInContext.has(part.slice(j,i))){ok.add(i);break;}
    return ok.has(part.length);
  });
}

/** A one-off formatting request alone is not recent project work. Do not clip a mixed
 * message into a purported original or drop substantive clauses about a project. */
export function oneOffStyle(value:string) {
  if(value.length>360||!temporary.test(value)||!communication.test(value)||stable.test(value))return false;
  const rest=value.normalize("NFKC").replace(/这次|此次|本次|本轮|这回|仅(?:限|此)|临时|今天|下次|这条|当前|\b(?:this (?:time|once|turn|answer|reply)|today|temporarily|just now)\b/giu," ");
  return abstractOnly(rest);
}

// A project deliverable can legitimately have a language or layout requirement.
// Require either an entirely abstract request or an explicit reply instruction,
// with the temporary scope in the same clause. Never edit the original text.
export function scopedReply(source:string,claim?:string) {
  if(!temporary.test(source)||!communication.test(source))return false;
  return source.split(/[。！？!?；;，,\n]|\.(?=\s|$)/u).some(part=>{
    const phrase=part.trim();
    if(!phrase||!temporary.test(phrase))return false;
    if(!oneOffStyle(phrase)&&!(described.test(phrase)&&
      /回答|答复|回复|\b(?:reply|answer|respond|response)\b/iu.test(phrase)))return false;
    if(claim===undefined||claim.includes(phrase))return true;
    const excerpt=claim.replace(/[。.!！\s]+$/u,"");
    // Quoting only the last words, or recasting a reply style as a general
    // preference, must not remove its time limit. Preserve unrelated facts.
    return communication.test(excerpt)&&(phrase.includes(excerpt)||
      !source.includes(claim)&&described.test(excerpt)&&abstractOnly(excerpt.normalize("NFKC")));
  });
}
