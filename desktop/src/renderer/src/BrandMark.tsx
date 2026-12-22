import { useId } from "react";

/**
 * HCX 标识「交汇」：两道弧线像风车一样交叉成 X，一道从另一道上方穿过（对话与 Agent 交织协作）。
 * 交叉处的缺口用遮罩剪出，放在任何底色上都成立；20px 及以下不剪缺口、线条加粗，避免看起来像断开。
 * 规则见 theme/DESIGN.md。主项目打包原稿在 desktop/packaging/brand/，前端副本原稿在 ui-screens/_brand/。
 */
export const BRAND_UNDER = "M38 11.5Q30 29 10.5 36.5";
export const BRAND_OVER = "M11.5 10Q29 18 36.5 37.5";

export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  const id = useId();
  const small = size <= 20;
  const width = small ? 7 : 6.2;
  return <svg className={className} width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
    {!small && <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48">
      <rect width="48" height="48" fill="#fff" />
      <path d={BRAND_OVER} stroke="#000" strokeWidth="12.5" strokeDasharray="0 13 14 100" />
    </mask>}
    <path d={BRAND_UNDER} stroke="currentColor" strokeWidth={width} strokeLinecap="round" mask={small ? undefined : `url(#${id})`} />
    <path d={BRAND_OVER} stroke="currentColor" strokeWidth={width} strokeLinecap="round" />
  </svg>;
}
