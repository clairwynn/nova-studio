import { readFileSync } from 'node:fs';

// Keep the hand-drawn front and rear ribbons intact. A moving mask reveals their filled outlines.
export function brandMarkup(): string {
  const svg = readFileSync(new URL('../../docs/stelaxis-3x/assets/stelaxis_icon_master.svg', import.meta.url), 'utf8');
  const parts = svg.split(/<!-- [1-4]\. [^>]+-->/);
  if (parts.length !== 5 || !svg.includes('id="clip-star"')) throw new Error('Stelaxis 图标图层需要检查');
  const [defs, back, star, front, glow] = parts;
  const mask = `<mask id="orbit-draw" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
    <ellipse pathLength="1" cx="512" cy="512" rx="416" ry="135" transform="rotate(-24 512 512)"
      fill="none" stroke="white" stroke-width="170" stroke-linecap="round" />
  </mask><linearGradient id="glint"><stop stop-color="white" stop-opacity="0"/>
    <stop offset=".5" stop-color="white" stop-opacity=".46"/><stop offset="1" stop-color="white" stop-opacity="0"/>
  </linearGradient>`;
  return defs!.replace('</defs>', mask + '</defs>').replace('<svg ', '<svg aria-hidden="true" ') +
    '<g mask="url(#orbit-draw)">' + back + '</g>' +
    '<g class="brand-star">' + star + '<g clip-path="url(#clip-star)"><rect class="brand-sweep" x="-480" y="-200" width="360" height="1500" fill="url(#glint)"/></g></g>' +
    '<g mask="url(#orbit-draw)">' + front + '</g>' +
    '<g class="brand-star">' + glow!.replace('</svg>', '</g></svg>');
}
