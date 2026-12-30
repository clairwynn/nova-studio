import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

// Keep the hand-drawn front and rear ribbons intact. A moving mask reveals their filled outlines.
function brandMarkup(): string {
  const svg = readFileSync(new URL('../../docs/stelaxis-3x/assets/stelaxis_icon_master.svg', import.meta.url), 'utf8')
    .replace(/<filter id="grain"[\s\S]*?<\/filter>/, '')
    .replace(/<rect[^>]*filter="url\(#grain\)"[^>]*\/>/, '');
  const parts = svg.split(/<!-- [1-4]\. [^>]+-->/);
  if (parts.length !== 5 || !svg.includes('id="clip-star"')) throw new Error('Stelaxis 图标图层需要检查');
  const [defs, back, star, front, glow] = parts;
  const mask = `<mask id="orbit-draw" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
    <ellipse pathLength="1" cx="512" cy="512" rx="416" ry="135" transform="rotate(-24 512 512)"
      fill="none" stroke="white" stroke-width="170" stroke-linecap="round" />
  </mask><linearGradient id="glint"><stop stop-color="white" stop-opacity="0"/>
    <stop offset=".5" stop-color="white" stop-opacity=".46"/><stop offset="1" stop-color="white" stop-opacity="0"/>
  </linearGradient>`;
  const motion = `<style>
    .brand-sweep { display: none; }
    @media (prefers-reduced-motion: no-preference) {
      #orbit-draw ellipse { stroke-dasharray: 1; animation: reveal-orbit .35s ease-out both; }
      .brand-star { transform-origin: 512px 512px; animation: raise-star .6s .25s cubic-bezier(.22,1,.36,1) both; }
      .brand-sweep { display: inline; animation: glint .5s .34s ease-out both; }
    }
    @keyframes reveal-orbit { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
    @keyframes raise-star { from { transform: scale(.92); opacity: 0; } to { transform: scale(1); opacity: 1; } }
    @keyframes glint { from { transform: translateX(-240px) skewX(-26deg); } to { transform: translateX(2030px) skewX(-26deg); } }
  </style>`;
  return defs!.replace('</defs>', mask + '</defs>' + motion) +
    '<g mask="url(#orbit-draw)">' + back + '</g>' +
    '<g class="brand-star">' + star + '<g clip-path="url(#clip-star)"><rect class="brand-sweep" x="-480" y="-200" width="360" height="1500" fill="url(#glint)"/></g></g>' +
    '<g mask="url(#orbit-draw)">' + front + '</g>' +
    '<g class="brand-star">' + glow!.replace('</svg>', '</g></svg>');
}

export function launchBrand(): Plugin {
  const source = brandMarkup();
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const fileName = `assets/launch-brand-${hash}.svg`;
  return {
    name: 'stelaxis-brand',
    transformIndexHtml: html => html.replace('<!-- stelaxis-brand -->',
      `<img class="launch-brand" src="/${fileName}" width="148" height="148" alt="" aria-hidden="true">`),
    generateBundle() { this.emitFile({ type: 'asset', fileName, source }); },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== `/${fileName}`) { next(); return; }
        response.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        response.end(source);
      });
    },
  };
}
