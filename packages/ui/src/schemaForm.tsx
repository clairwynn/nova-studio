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
  return (
    <div className="space-y-4">
      {fields.map((field) => {
        const currentVal = values[field.key];
        const isRedacted = Boolean(field.secret || field.type === 'password') && currentVal === '__REDACTED__';
        const raw = currentVal !== undefined ? currentVal : (field.defaultValue ?? '');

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
              <Select value={String(raw)} onChange={(e) => onChange(field.key, e.target.value)}>
                {(field.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            ) : field.type === 'number' ? (
              <Input
                type="number"
                value={currentVal === undefined || currentVal === '' ? '' : String(raw)}
                placeholder={field.placeholder}
                onChange={(e) => {
                  if (e.target.value === '') {
                    onChange(field.key, undefined);
                  } else {
                    const n = Number(e.target.value);
                    onChange(field.key, Number.isFinite(n) ? n : undefined);
                  }
                }}
              />
            ) : field.type === 'textarea' ? (
              <Textarea
                rows={4}
                value={String(raw)}
                placeholder={field.placeholder}
                className="font-mono text-xs"
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            ) : field.type === 'folder' ? (
              <PathPickerInput
                value={String(raw)}
                placeholder={field.placeholder}
                onChange={(v) => onChange(field.key, v)}
                onPick={onPickFolder ? () => onPickFolder(field.label) : undefined}
              />
            ) : field.type === 'path' ? (
              <PathPickerInput
                value={String(raw)}
                placeholder={field.placeholder}
                onChange={(v) => onChange(field.key, v)}
                onPick={onPickFile ? () => onPickFile(field.label) : undefined}
              />
            ) : field.type === 'password' || field.secret ? (
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  value={isRedacted ? '' : String(raw)}
                  placeholder={isRedacted ? '已安全保存（留空保持不变）' : field.placeholder}
                  onChange={(e) => onChange(field.key, e.target.value === '' && isRedacted ? '__REDACTED__' : e.target.value)}
                />
                {isRedacted ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => onChange(field.key, '')}
                  >
                    清除
                  </Button>
                ) : null}
              </div>
            ) : field.type === 'boolean' ? null : (
              <Input
                type="text"
                value={String(raw)}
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
