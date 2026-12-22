import { THEME_CHOICES, type ThemeChoice } from "../../shared/types";

const themeLabels = { system: "跟随系统", light: "浅色", dark: "深色" };

function ThemeSample({ scheme }: { scheme: "light" | "dark" }) {
  return <span className={`theme-sample scheme-${scheme}`}>
    <span className="sample-question">换个问候语</span>
    <span>可以这样写。</span>
    <code><span className="hljs-keyword">const</span> hi = <span className="hljs-string">"你好"</span></code>
    <span className="diff"><span className="del">− 早安</span><span className="add">+ 你好</span></span>
  </span>;
}

/** One density card: a radio choice like the theme cards (the whole card is its label). */
function DensityCard({ compact, selected, onChoose }: { compact: boolean; selected: boolean; onChoose: () => void }) {
  return <label className={`density-sample ${compact ? "dense" : "standard"}${selected ? " selected" : ""}`}>
    <span className="density-label"><input type="radio" name="density" value={compact ? "compact" : "standard"}
      data-testid={compact ? "density-compact" : "density-standard"} checked={selected} onChange={onChoose} />{compact ? "紧凑" : "标准"}</span>
    <span className="density-chat" aria-hidden="true"><span>今天改了哪些内容？</span><small>思考 · 2 秒</small>
      <span>完成了两项调整。</span><ul><li>更新问候语</li><li>补充使用示例</li></ul>
      <small>后台任务已完成</small></span>
  </label>;
}

export function AppearanceSettings({ theme, onTheme, saving, compact, onCompact }: {
  theme: ThemeChoice; onTheme: (choice: ThemeChoice) => void; saving: boolean; compact: boolean; onCompact: (enabled: boolean) => void;
}) {
  return <>
    <h4 id="settings-theme">主题</h4>
    <div className="theme-choices" role="radiogroup" aria-labelledby="settings-theme">{THEME_CHOICES.map(choice =>
      <label key={choice} className="theme-card">
        <span className={`theme-preview${choice === "system" ? " split" : ""}`} aria-hidden="true">
          {choice !== "dark" && <ThemeSample scheme="light" />}{choice !== "light" && <ThemeSample scheme="dark" />}
        </span>
        <span className="theme-caption"><input type="radio" name="theme" value={choice} data-testid={`theme-${choice}`}
          checked={theme === choice} disabled={saving && theme !== choice} onChange={() => onTheme(choice)} />{themeLabels[choice]}</span>
      </label>)}</div>
    <h4 id="settings-density">对话密度</h4>
    <p className="hint density-hint">紧凑会缩小段落和列表间距，收起后台事件的留白。</p>
    <div className="density-previews" role="radiogroup" aria-labelledby="settings-density" data-testid="compact-chat-choice">
      <DensityCard compact={false} selected={!compact} onChoose={() => onCompact(false)} />
      <DensityCard compact selected={compact} onChoose={() => onCompact(true)} />
    </div>
  </>;
}
