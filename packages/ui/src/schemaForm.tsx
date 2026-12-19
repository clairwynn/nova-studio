import React from 'react';
import type { SettingsField } from '@nova/plugin-sdk';
import { Input, PathPickerInput, Select, Switch } from './components.js';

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
        const raw = values[field.key] ?? field.defaultValue ?? '';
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
                value={String(raw)}
                placeholder={field.placeholder}
                onChange={(e) => onChange(field.key, e.target.value === '' ? '' : Number(e.target.value))}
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
            ) : field.type === 'boolean' ? null : (
              <Input
                type={field.type === 'password' ? 'password' : 'text'}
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
