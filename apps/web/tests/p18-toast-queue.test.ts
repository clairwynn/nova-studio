import { expect, it } from 'vitest';
import { mergeToastItems, type ToastItem } from '../src/lib/toast.js';

const item = (id: number, level: ToastItem['level'], title: string, subject?: string): ToastItem =>
  ({ id, level, title, detail: '可读插件名称', subject });

it('clears an earlier error once that same plugin recovers', () => {
  const messages = [
    item(1, 'success', '已停用', 'plugin:a'),
    item(2, 'error', '停用失败', 'plugin:a'),
    item(3, 'success', '已启用', 'plugin:a'),
    item(4, 'success', '已重载', 'plugin:a'),
    item(5, 'success', '已重载', 'plugin:b'),
  ];
  const visible = messages.reduce((current, message) => mergeToastItems(current, message), [] as ToastItem[]);
  expect(visible.map(({ id }) => id)).toEqual([4, 5]);
});

it('preserves pending errors when unrelated successes fill the rail', () => {
  const blockers = [item(1, 'error', '写入失败'), item(2, 'error', '账户错误'), item(3, 'error', '读取失败')];
  expect(mergeToastItems(blockers, item(4, 'success', '已启用', 'plugin:a'))).toEqual([
    ...blockers, item(4, 'success', '已启用', 'plugin:a'),
  ]);
});
