import type { DatasetMedia } from '@stelaxis/plugin-sdk';

export function summarize(items:DatasetMedia[]){
  const sizes=new Map<string,number>(), tags=new Map<string,number>();
  for(const item of items){
    if(item.width && item.height){
      const key=item.width+' × '+item.height;
      sizes.set(key,(sizes.get(key)??0)+1);
    }
    const words=new Set<string>();
    for(const line of item.caption.split(/\r?\n/)){
      if(/[。！？]|(?:[.!?]\s|[.!?]$)/.test(line))continue;
      for(const word of line.split(/[,，]/)){
        const key=word.trim().normalize('NFKC').toLocaleLowerCase();
        if(key&&key.length<=100&&key.split(/\s+/).length<=5)words.add(key);
      }
    }
    for(const word of words)tags.set(word,(tags.get(word)??0)+1);
  }
  const count=(f:(item:DatasetMedia)=>boolean)=>items.filter(f).length;
  return {total:items.length,dominantResolution:[...sizes].sort((a,b)=>b[1]-a[1])[0]?.[0]??null,
    unpaired:count(i=>!!i.unpaired),corrupted:count(i=>i.corrupted),transparent:count(i=>i.transparent),
    missing:count(i=>i.captionStatus==='missing'||i.captionStatus==='empty'),empty:count(i=>i.captionStatus==='empty'),
    readonly:count(i=>!i.captionEditable),small:count(i=>i.lowRes),
    frequencies:[...tags].sort((a,b)=>b[1]-a[1]).slice(0,300)};
}
