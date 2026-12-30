import { useEffect } from 'react';
import './SidebarVisitor.css';

export type Visitor = 'gemini' | 'dragon';

// CatVinci Studio, designs by ZipZipPipe. These PNGs are licensed separately.
// See THIRD-PARTY-NOTICES.md for the sources and CC BY-NC-SA 4.0 terms.
const portraits = {
  gemini: new URL('./visitors/gemini-07-celebrate.png', import.meta.url).href,
  dragon: new URL('./visitors/gpt-04-happy.png', import.meta.url).href,
};

const lines = {
  gemini: [
    ['嘿嘿，', '被你发现了'],
    ['喵呜，', '接住我！'],
    ['抱一下，', '就一下！'],
    ['分你一颗', '小星星'],
    ['爪爪都', '举酸啦！'],
    ['数到七，', '扑过来！'],
    ['你也在', '找我呀？'],
  ],
  dragon: [
    ['好耶，', '轮到我啦！'],
    ['龙角只给', '摸一下哦'],
    ['说好啦，', '拉钩！'],
    ['一、二、三，', '击掌！'],
    ['我的角又', '露馅啦？'],
    ['小龙也', '想被夸！'],
    ['攒了七下的', '好运，给你！'],
  ],
} as const;

export function SidebarVisitor({
  visitor, index, onDismiss,
}: { visitor: Visitor; index: number; onDismiss?: () => void }) {
  useEffect(() => {
    if (!onDismiss) return;
    const timer = window.setTimeout(onDismiss, 4_000);
    return () => window.clearTimeout(timer);
  }, [visitor, index, onDismiss]);
  const pair = lines[visitor][index % lines[visitor].length]!;
  const cat = visitor === 'gemini';
  return (
    <div className="sidebar-visitor" data-sidebar-visitor={visitor} role="status">
      <div className="sidebar-visitor__window">
        <img width={240} height={240} src={portraits[visitor]} draggable={false}
          alt={cat ? '哈吉米猫娘' : 'GPT 白龙娘'} />
      </div>
      <span className="sidebar-visitor__copy" aria-label={pair.join('')}>
        <span>{pair[0]}</span><span>{pair[1]}</span>
        <i aria-hidden="true" />
      </span>
    </div>
  );
}
