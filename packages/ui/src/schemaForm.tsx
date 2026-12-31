import { useId, useRef, useState, type ChangeEvent, type FC } from 'react';
import type { SettingsField } from '@stelaxis/plugin-sdk';
import { Button, Input, PathPickerInput, Select, Switch, Textarea } from './components.js';
import { InfoTooltip } from './InfoTooltip.js';

export interface SchemaFormProps {
  fields: SettingsField[];
  values: Record<string, unknown>;
  savedValues?: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  /** A validating form can retain incomplete numbers across blur and reject submission. */
  onInvalidNumber?: (key: string, text: string) => void;
  onPickFolder?: (title?: string) => Promise<string | null>;
  onPickFile?: (title?: string) => Promise<string | null>;
  errors?: Record<string, string>;
}

const REDACTED = '__REDACTED__';
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
type NumericDraft = { text: string; previous: string; committed?: string };

function numericValue(text: string): number | null | undefined {
  if (!text.trim()) return null;
  if (!DECIMAL.test(text.trim())) return;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

export const SchemaForm: FC<SchemaFormProps> = ({
  fields,
  values,
  savedValues,
  onChange,
  onInvalidNumber,
  onPickFolder,
  onPickFile,
  errors,
}) => {
  const formId = useId();
  const [drafts, setDrafts] = useState<Record<string, NumericDraft>>({});
  const sec = useRef<Record<string, 1 | 2>>({});

  return (
    <div className="space-y-4">
      {fields.map((field) => {
        const k = field.key, cur = values[k], s = sec.current, tp = field.type;
        const t = tp !== 'boolean' && (field.secret || tp === 'password') ? 'password' : tp;
        const isSec = t === 'password', isNum = t === 'number', isRedacted = isSec && cur === REDACTED;
        if (!savedValues && isSec) isRedacted ? (s[k] = 1) : cur == null && delete s[k];
        const st = s[k];
        const hasSaved = isSec && (savedValues ? savedValues[k] === REDACTED : isRedacted || Boolean(st));
        const pendingClear = hasSaved && cur === '' && (Boolean(savedValues) || st === 2);
        const raw = cur !== undefined ? cur : field.defaultValue;
        const strVal = raw == null || (isNum && typeof raw === 'number' && !Number.isFinite(raw)) ? '' : String(raw);
        const draft = isNum ? drafts[k] : undefined;
        const fieldText = draft && (draft.previous === strVal || draft.committed === strVal) ? draft.text : strVal;
        const err = errors?.[k]?.trim(), inputId = `${formId}-${k}`, errorId = `${inputId}-error`;
        const a11y = err
          ? { id: inputId, 'aria-invalid': true as const, 'aria-describedby': errorId, style: { borderColor: 'var(--stelaxis-red)' } }
          : { id: inputId };
        let displayLabel = field.label;
        let unit = '';
        let extra = '';
        const trailing = /^(.+?)\s*[（(]([^（）()]+)[）)]\s*$/.exec(field.label);
        const title = trailing?.[1]?.trim();
        const note = trailing?.[2]?.trim();
        if (title && note) {
          const [unitName = '', ...rest] = note.split(/\s*[，,;；]\s*/);
          if (isNum && /^(?:秒|分钟|小时|次|步|%|ms|s|min|h|[kmg]?b|px|cu)$/i.test(unitName)) {
            displayLabel = title;
            unit = unitName;
            extra = rest.join('，');
          } else if (/(?:选填|必填|默认|留空|示例|例如|只读|禁用|启用|不限)/u.test(note)
              || (isNum && (note.length > 6 || rest.length > 0 || /[=：:]/u.test(note)))) {
            displayLabel = title;
            extra = note;
          }
        }
        const tip = Array.from(new Set([extra, field.description?.trim()].filter(Boolean))).join(' · ');
        const set = (v: unknown) => onChange(k, v);
        const onStr = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => set(e.target.value);
        const picker = t === 'folder' ? onPickFolder : onPickFile;
        const tail = isSec
          ? (isRedacted || pendingClear) && (
              <Button
                type="button"
                variant={isRedacted ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => { if (!savedValues) s[k] = isRedacted ? 2 : 1; set(isRedacted ? '' : REDACTED); }}
              >
                {isRedacted ? '清除' : '撤销清除'}
              </Button>
            )
          : unit && (
              <span
                style={{ background: 'var(--stelaxis-surface-hover)', borderColor: 'var(--stelaxis-border)', color: 'var(--stelaxis-text-secondary)' }}
                className="flex items-center h-9 px-2.5 rounded-xl border text-xs font-medium shrink-0 select-none"
              >
                {unit}
              </span>
            );
        const inp = (
          <Input
            {...a11y}
            type={isSec ? 'password' : 'text'}
            inputMode={isNum ? 'decimal' : undefined}
            autoComplete={isSec ? 'off' : undefined}
            className={isNum ? 'tabular-nums min-w-0' : 'min-w-0'}
            value={isRedacted ? '' : fieldText}
            onBlur={isNum ? () => setDrafts(({ [k]: _draft, ...rest }) => rest) : undefined}
            placeholder={isRedacted ? '已安全保存（留空保持不变）' : pendingClear ? '已标记清除（保存后生效）' : field.placeholder}
            onChange={(e) => {
              const v = e.target.value;
              if (isSec) {
                if (!v && hasSaved && !pendingClear) return set(REDACTED);
                if (!savedValues && v && st === 2) s[k] = 1;
              }
              if (!isNum) { set(v); return; }
              const value = numericValue(v);
              setDrafts(current => ({
                ...current,
                [k]: { text: v, previous: strVal, committed: value === undefined ? undefined : String(value ?? '') },
              }));
              if (value === undefined) { onInvalidNumber?.(k, v); return; }
              if (value === null ? raw !== null : value !== raw) set(value);
            }}
          />
        );

        return (
          <div key={k} className="space-y-1.5 min-w-0">
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <label htmlFor={inputId} className="text-[13px] font-medium">{displayLabel}</label>
                {tip && <InfoTooltip content={tip} label={`${field.label}说明`} />}
              </div>
              {t === 'boolean' && <Switch id={inputId} ariaLabel={displayLabel} checked={Boolean(raw)} onChange={set}
                aria-invalid={err ? true : undefined} aria-describedby={err ? errorId : undefined} />}
            </div>
            {t === 'boolean' ? null : t === 'select' ? (
              <Select {...a11y} value={strVal} onChange={onStr}>
                {(field.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            ) : t === 'textarea' ? (
              <Textarea {...a11y} rows={4} value={strVal} placeholder={field.placeholder} className="font-mono text-xs" onChange={onStr} />
            ) : t === 'folder' || t === 'path' ? (
              <PathPickerInput inputProps={a11y} value={strVal} placeholder={field.placeholder} onChange={set} onPick={picker && (() => picker(field.label))} />
            ) : (
              <div className="flex items-center gap-2 min-w-0">{inp}{tail || null}</div>
            )}
            {err && <p id={errorId} role="alert" className="text-[11px]" style={{ color: 'var(--stelaxis-red)' }}>{err}</p>}
          </div>
        );
      })}
    </div>
  );
};
