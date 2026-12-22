import { createContext, useId } from "react";

/**
 * Lets editors inside the settings dialog that save through their own API (个人记忆, 记忆设置) share the dialog's
 * save status and error line, and lets the dialog save their unsaved text before it closes.
 * Outside the dialog (the conversation's memory popover) there is no provider and they report errors themselves.
 */
export type SettingsSaver = {
  /** Shows the save in the footer; a failure becomes the footer's error and is thrown again. */
  track<T>(run: Promise<T>, what: string): Promise<T>;
  /** Registers a function that saves pending edits; closing the dialog waits for it and stays open if it returns false. */
  flush(save: () => Promise<boolean>): () => void;
};
export const SettingsSave = createContext<SettingsSaver | null>(null);

export function SettingsToggle({ label, hint, checked, disabled, onChange, testId }: {
  label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void; testId?: string;
}) {
  const id = useId();
  return <div className="settings-row">
    <div><label htmlFor={id}>{label}</label>{hint && <p className="hint" id={id + "-hint"}>{hint}</p>}</div>
    <input className="settings-switch" type="checkbox" id={id} aria-describedby={hint ? id + "-hint" : undefined}
      data-testid={testId} checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
  </div>;
}
