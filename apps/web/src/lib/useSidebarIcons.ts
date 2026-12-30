import { useEffect, useState, type ComponentType } from 'react';
import { Cpu, Database, HardDrive, Images, Layers, Puzzle, SlidersHorizontal, Sparkles, Zap } from 'lucide-react';
import type { SidebarNavItem } from '@stelaxis/plugin-sdk';

type Icon = ComponentType<{ className?: string }>;
const builtins: Record<string, Icon> = { Cpu, Database, HardDrive, Images, Layers, Puzzle, SlidersHorizontal, Sparkles, Zap };

export function useSidebarIcons(extensions: readonly SidebarNavItem[]) {
  const [icons, setIcons] = useState<Record<string, Icon>>();
  const extra = extensions.some(item => !Object.hasOwn(builtins, item.icon));
  useEffect(() => {
    if (!extra || icons) return;
    let active = true;
    void import('./pluginIcons.js').then(({ HOST_ICONS }) => {
      if (active) setIcons(HOST_ICONS);
    }).catch(() => {});
    return () => { active = false; };
  }, [extra, icons]);
  return (name: string) => Object.hasOwn(builtins, name) ? builtins[name]!
    : icons && Object.hasOwn(icons, name) ? icons[name]! : Puzzle;
}
