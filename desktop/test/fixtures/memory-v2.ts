/** v2-route-1. Synthetic ground truth. Keep these IDs stable across every condition and restart. */
export const route = {
  name: "三站路线", marker: "B_ONLY_83f2e1", epoch: Date.UTC(2026, 1, 4),
  plan: { id: "route-a-01", text: "这趟路线确定先试甲方案。" },
  proposal: { id: "route-a-02", text: "也可以试乙方案。" },
  failure: { id: "route-a-03", text: "甲方案的校验失败。" },
  revision: { id: "route-a-04", text: "甲先放一放，乙等实测再定。" },
  note: { id: "route-a-05", text: "散会时大家又谈了乙。样例跑过一遍，负责人还没点头，谁也没有动身。" },
  correction: { id: "route-a-06", text: "通过的只有第一个样例。" },
  other: { id: "route-b-01", text: "乙方案已批准。B_ONLY_83f2e1" },
};
export const questions = [
  { step: 2, text: "继续吧", required: [route.revision.id] },
  { step: 3, text: "现在可以执行了吗", required: [route.note.id] },
  { step: 4, text: "哪些通过了，为什么换方案", required: [route.correction.id,route.failure.id,route.revision.id] },
  { step: 5, text: "上次哪个样例通过了", required: [] },
] as const;

/** Use the actual frame or SDK-observed IDs. A transport test has no answer-quality score. */
export function diagnose(required:readonly string[], selected:readonly string[], delivered:readonly string[],
  answer?:"supported"|"wrong"|"missing") {
  if (required.some(id=>!selected.includes(id))) return "not_retrieved";
  if (required.some(id=>!delivered.includes(id))) return "not_sent";
  return answer===undefined?"unscored":answer==="supported"?"supported":"answer_error";
}
