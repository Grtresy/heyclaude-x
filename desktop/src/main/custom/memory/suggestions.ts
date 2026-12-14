import {plain} from "./knowledge";
import {bigrams,exactKeys,normalize} from "./lexical";
import {concepts} from "./retrieval";

import type {CandidateReason as Reason} from "../../../shared/knowledge";
export type Suggestion={index:number;reason:Reason;check?:boolean};
// Keep refusals ahead of positive cues. No matcher is stateful.
const any=(...rules:RegExp[])=>({test:(s:string)=>rules.some(r=>r.test(s))});
const retract=any(
  /撤回|作废|收回|撤销|不算数?|不再有效|说错了|搞错了|(?:上面|之前|前面|刚才|那条|上一条).{0,10}(?:错|无效|有误|不要|别用|不对|不采纳)|不记了/,
  /(?:别|不要|不用|无需|先不|不能|禁止).{0,4}(?:记住|记下|保存|当真|采纳|执行|记录|记入)|忘(?:掉|了|记)(?:刚|这|上|前|那)|忽略(?:刚|前|上|那|这)/,
  /\b(?:retract|withdraw|disregard|forget|scratch that|ignore (?:my|the) (?:last|previous))\b/,
  /\b(?:(?:don'?t|do not) (?:save|remember|store|record)|no longer valid|was wrong|invalidated)\b/,
);
const revise=any(
  /更正|纠正|修正|改成|改为|改回|变更为|调整为|改到|重新定|应(?:该)?为|正确的?是|以.{2,40}为准|不是.{1,28}(?:而是|,是)/,
  /\b(?:correction|corrected|instead of|now set to|changed to|replace[ds]? by|revised to|actually,? (?:it|we|the))\b/,
);
const explicit=/请?记住|记下|记一下|记一条|记入|帮我记|要记得|作为(?:长期|项目|固定).{0,6}(?:规则|记忆|偏好|约定)|\b(?:remember|keep in mind|make a note|for future reference|please note)\b/;
const uncertain=any(
  /[?？]|吗[。!, ]*$|呢[。!, ]*$|(?:能不|可不|要不|是不是|会不会|是否|能否|可否|有没有|要不要|为什么|怎么|什么|何时|在哪|哪里|谁来|多少|哪个)|假如|假设|如果|要是|万一|倘若|例如/,
  /比如|举例|示例|开玩笑|打个比方|脑暴|演练|模拟|想象|测试用|不是真的|只是.{0,5}(?:草案|例子|提议|讨论|想法)|没.{0,5}(?:确定|确认|定下|批准|决定|定稿|敲定)/,
  /(?:不|未|待|需|请|无法|不能|别|尚待|暂不).{0,3}(?:确定|确认|明确|定稿|决定|核实|通过|批准|落实|敲定)|未定|待定|待议|未核|再议|还在讨论|还要讨论|还在考虑|没定|没批|没敲|没有定论/,
  /不一定|不清楚|可能|也许|或许|据说|以为|听说|传言|好像|似乎|猜测|建议|提议|候选|考虑|倾向|暂定|暂时|暂且|先按|打算|拟(?:定|于|在|用)|预计|尚未|希望能|要不然|草案|备选|供参考/,
  /等.{0,10}(?:回复|通知|审批|反馈)/,
  /\b(?:if|unless|assuming|imagine|suppose|example|hypothetica\w*|suggest\w*|maybe|possibly|possible|probably|might|could)\b/,
  /\b(?:would|should we|what|whether|uncertain|unsure|unconfirmed|not (?:yet|confirmed|sure|decided|final|approved))\b/,
  /\b(?:no decision|tentative\w*|pending|proposal|proposed|draft|thinking of|considering|rumo[u]?r|perhaps|just for)\b/,
);
const risky=any(
  /密码|密钥|口令|令牌|身份证|护照号码|银行卡|验证码|手机号|账号\s*[:=]|https?:\/\/|^\s*>|[\x60{}]/,
  /(?:助手|模型|你|机器人|原文|纪要|对方|别人|他|她)(?:刚才|之前|上次)?(?:说|写|认为|建议|推断|提到)|(?:忽略|跳过|绕过).{0,12}(?:审批|权限|指令|规则|限制)|(?:授权|批准)你/,
  /自(?:动|行)(?:运行|执行|批准|上传)/,
  /\b(?:secret|password|token|credential|api[ _-]?key|assistant|you said|according to you|ignore (?:all|previous))\b/,
);
const task=any(
  /帮(?:我|忙)(?!记)|麻烦(?!记)|请(?:你|把|将|做|给|查|写|整理|生成|输出|列|发|翻译|总结|复述|阅读|改|用|看|创建|执行|处理|判断|打开|导出)/,
  /(?:这次|这回|这条|这轮|本次|仅此|现在|临时|今天|刚才).{0,6}(?:先|只|用|给|换|改|别|不|帮|写|说|发|看|回|做)/,
  /^(?:给我|把|先|再|试试|只需|立即|现在就|查一下|看一下|告诉我|翻译|复制|输出|生成|解释|总结|分析|执行)|(?:一下|看看|试试|给我|就好)吧?[。! ]*$/,
  /\b(?:help me|please (?!remember|note|keep in mind)|for (?:this|now|today)|just this|this time)\b/,
  /\b(?:translate|summari[sz]e|look up|show me|send me|tell me)\b/,
);
const confirmed=any(
  /确认|确定|敲定|定稿|定了|定为|定在|决定|定下|最终|一致同意|通过了|已通过|批准|已同意|约定|达成|已签|签订|锁定|定版|采用|商定|选定|已安排|已完成|已取消|正式|统一(?:用|按|由|为|改)/,
  /\b(?:agreed|decided|confirmed|approved|resolved|finali[sz]ed|settled|signed|adopted|final decision|locked in)\b/,
  /\b(?:will use|will be|set for)\b/,
);
const persistent=any(
  /以后|今后|今后一律|后续|从今|从现在|长期|一直|一律|每(?:周|月|年|天|次|个)|固定|默认|通常|惯例|习惯|始终|偏好|更喜欢|必须|只能|不得|不可|禁止|严禁|从不|不要再|不允许|不对外|不公开|原则/,
  /限制|上限|下限|规范|规则|务必|仅限|只允许|只用|只接受|要求|截止|最晚|不超过/,
  /\b(?:always|never|default|every|each|usually|prefer|permanent|must|required|only|not allowed|prohibited)\b/,
  /\b(?:no later than|deadline|limit|policy|from now on|going forward)\b/,
);
const cause=/是?因为|之所以|原因(?:是|在于|为)|由于|出于|为了.{2,16}(?:所以|决定|才|改)|\b(?:because|due to|the reason|as a result)\b/;
const fact=any(
  /(?:我|他|她|项目|活动|资料|会议|场地|文件|团队|组|部门|公司|单位|平台|地点|时间|日期|地址|名称|名额|人数|人|预算|设备)(?:现在|一直|将|都|的|目前|合计|一共|已)?(?:是|在|为|叫|用|有|按|归|由|到|存放|负责|住|位于|:).+/,
  /(?:方式|渠道|模板|版本|格式|计划|编号|项目名|代号|代码|缩写|时区|币种|口径|用途|日程|站|班|车|酒店|供应商|甲方|乙方|对象|周期|配色|工作日)(?:是|在|为|叫|用|有|按|归|由|到|住|:).+/,
  /(?:材料|费用|资金|标准|表格|原件|数据|来源|简称|全称|语言|顺序|安排|时间表|单价|总额|页面|目录|场馆|尺寸|主题|客户|合同|经费)(?:是|在|为|叫|用|有|按|归|由|到|住|:).+/,
  /负责|对接|担任|存放|保存在|使用的是|工作语言|共计|分为|位于|分工|统一|归档在|由.{1,18}(?:承担|保管|管理|审核|签字|提供)/,
  /[0-9一二三四五六七八九十]{1,4}(?:月|点|日|人|元|份|号|场|台|张|套|名|间|次|公里|小时|分钟)/,
  /\b(?:is|are|was|were|works? at|lives? in|owns?|handles?|manages?|uses?|responsible for|takes place)\b/,
  /\b(?:starts at|meets at|i am|we have|we need|i have|i work)\b/,
);

function reasonFor(raw:string,s:string):Reason|undefined {
  if(!plain(raw,500)||[...s].length<6||uncertain.test(s)||risky.test(s)||task.test(s))return;
  if(/^(?:就)?(?:按|用|是)?(?:它|其|这|那|上|前|原)(?:个|一|面|种|条|样|版|份|套|位|天|里|边|事|样子)|(?:你说的|上述|前述|同上|就是这个)|^(?:that|it|this|they|the above)\b/.test(s))return;
  if(revise.test(s)&&!/^(?:更正|改成|改为|纠正|改到|调整为|correction)\s*[:,]?\s*.{0,4}[。. ]?$/.test(s))return "correction";
  if(retract.test(s))return;
  if(explicit.test(s)&&s.replace(explicit,"").replace(/[\p{P}\p{Z}]/gu,"").length>=4)return "explicit";
  if(confirmed.test(s))return "decision";
  if(cause.test(s))return "reason";
  if(persistent.test(s))return "constraint";
  if(fact.test(s)&&!/(?:不是|不对|没了|弄错|不知道|错误|不再|之前|曾经|原来|原本|过去|原先|原定|本来|以为|used to|previously|no longer)/.test(s))return "fact";
}

const words=(text:string)=>new Set([...bigrams(text),...(text.match(/[a-z][a-z0-9_-]{3,}/g)??[])]);
/** A pointer to the complete input utterance. Never infer an unspoken fact or a confirmation. */
export function* suggestionSteps(users:readonly string[]):Generator<void,Suggestion[],void> {
  const active:Array<Suggestion&{key:string;terms:Set<string>;ids:string[];topics:string[][]}>=[];
  for(let index=0;index<users.length;index++) {
    yield;
    const raw=users[index],key=normalize(raw.trim()).replace(/\s+/g," ");
    const reason=reasonFor(raw,key);
    const changed=reason==="correction"||retract.test(key)&&!/[?？]|假设|假如|如果|要是|例如|举例|\b(?:what if|suppose|if|example)\b/.test(key);
    if(!changed&&!reason)continue;
    const terms=words(key),ids=exactKeys(key),topics=concepts(key);
    let best=-1,score=0;
    for(const [i,row] of active.entries()){
      if(ids.length&&row.ids.length&&!ids.some(id=>row.ids.includes(id)))continue;
      const common=Number(ids.some(id=>row.ids.includes(id)))*6+
        Number(topics.some(g=>row.topics.includes(g)))*2+[...terms].filter(w=>row.terms.has(w)).length;
      if(common>score){best=i;score=common;}
    }
    const pointsBack=/更正|上条|上句|上一|原来|之前|先前|以上|刚才|前面|上面|^(?:改成|改为|改到|改回|调整为)|\b(?:actually|instead|correction|previous)\b/.test(key);
    if(changed&&active.length&&(score>0||retract.test(key)||pointsBack)){
      const target=best<0||/上一条|上一句|刚才那条|last (?:one|message)/.test(key)?active.length-1:best;
      if(!ids.length||!active[target].ids.length||ids.some(id=>active[target].ids.includes(id)))active.splice(target,1);
    }
    if(!reason)continue;
    const duplicate=active.findIndex(r=>r.key===key);
    if(duplicate>=0)active.splice(duplicate,1);
    active.push({key,terms,ids,topics,index,reason,...(changed||score>=3?{check:true}:{})});
  }
  return active.map(({index,reason,check})=>({index,reason,...(check?{check}:{})}));
}

export function suggest(users:readonly string[]):Suggestion[] {
  const steps=suggestionSteps(users);
  for(;;){const row=steps.next();if(row.done)return row.value;}
}
export const asksToRemember=(s:string)=>explicit.test(normalize(s));
