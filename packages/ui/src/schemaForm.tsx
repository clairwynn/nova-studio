import React from 'react';
import type { SettingsField } from '@nova/plugin-sdk';
import { Button, Input, PathPickerInput, Select, Switch, Textarea } from './components.js';

export interface SchemaFormProps {
  fields: SettingsField[];
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  onPickFolder?: (title?: string) => Promise<string | null>;
  onPickFile?: (title?: string) => Promise<string | null>;
}

export const SchemaForm: React.FC<SchemaFormProps> = ({
  fields,
  values,
  onChange,
  onPickFolder,
  onPickFile,
}) => {
  const [hadSavedSecret, setHadSavedSecret] = React.useState<Record<string, boolean>>({});
  const [explicitlyCleared, setExplicitlyCleared] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    setHadSavedSecret((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const f of fields) {
        if ((f.secret || f.type === 'password') && values[f.key] === '__REDACTED__' && !next[f.key]) {
          next[f.key] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [fields, values]);

  return (
    <div className="space-y-4">
      {fields.map((field) => {
        const currentVal = values[field.key];
        const isSecret = Boolean(field.secret || field.type === 'password');
        const isRedacted = isSecret && currentVal === '__REDACTED__';
        const raw = currentVal !== undefined ? currentVal : (field.defaultValue ?? '');
        const strVal = raw === null || raw === undefined ? '' : String(raw);

        return (
          <div key={field.key} className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[13px] font-medium">{field.label}</label>
              {field.type === 'boolean' ? (
                <Switch checked={Boolean(raw)} onChange={(v) => onChange(field.key, v)} />
              ) : null}
            </div>
            {field.description ? (
              <p className="text-[11px]" style={{ color: 'var(--nova-text-secondary)' }}>
                {field.description}
              </p>
            ) : null}
            {field.type === 'select' ? (
              <Select value={strVal} onChange={(e) => onChange(field.key, e.target.value)}>
                {(field.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            ) : field.type === 'number' ? (
              <Input
                type="number"
                value={raw === undefined || raw === null || raw === '' ? '' : String(raw)}
                placeholder={field.placeholder}
                onChange={(e) => {
                  if (e.target.value === '') {
                    onChange(field.key, null);
                  } else {
                    const n = Number(e.target.value);
                    onChange(field.key, Number.isFinite(n) ? n : null);
                  }
                }}
              />
            ) : field.type === 'textarea' ? (
              <Textarea
                rows={4}
                value={strVal}
                placeholder={field.placeholder}
                className="font-mono text-xs"
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            ) : field.type === 'folder' ? (
              <PathPickerInput
                value={strVal}
                placeholder={field.placeholder}
                onChange={(v) => onChange(field.key, v)}
                onPick={onPickFolder ? () => onPickFolder(field.label) : undefined}
              />
            ) : field.type === 'path' ? (
              <PathPickerInput
                value={strVal}
                placeholder={field.placeholder}
                onChange={(v) => onChange(field.key, v)}
                onPick={onPickFile ? () => onPickFile(field.label) : undefined}
              />
            ) : isSecret ? (
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  value={isRedacted ? '' : strVal}
                  placeholder={
                    isRedacted
                      ? '已安全保存（留空保持不变）'
                      : explicitlyCleared[field.key]
                        ? '已标记清除（保存后生效）'
                        : field.placeholder
                  }
                  onChange={(e) => {
                    const nextText = e.target.value;
                    if (nextText === '' && hadSavedSecret[field.key] && !explicitlyCleared[field.key]) {
                      onChange(field.key, '__REDACTED__');
                    } else {
                      if (nextText !== '' && explicitlyCleared[field.key]) {
                        setExplicitlyCleared((p) => ({ ...p, [field.key]: false }));
                      }
                      onChange(field.key, nextText);
                    }
                  }}
                />
                {isRedacted ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setExplicitlyCleared((p) => ({ ...p, [field.key]: true }));
                      onChange(field.key, '');
                    }}
                  >
                    清除
                  </Button>
                ) : hadSavedSecret[field.key] && explicitlyCleared[field.key] ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setExplicitlyCleared((p) => ({ ...p, [field.key]: false }));
                      onChange(field.key, '__REDACTED__');
                    }}
                  >
                    撤销清除
                  </Button>
                ) : null}
              </div>
            ) : field.type === 'boolean' ? null : (
              <Input
                type="text"
                value={strVal}
                placeholder={field.placeholder}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};
