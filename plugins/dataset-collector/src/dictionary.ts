import type { DictionaryEntry } from '@stelaxis/plugin-sdk';
import raw from './lexicon.json';

const norm=(v:string)=>v.trim().normalize('NFKC').replace(/\s+/g,'_').toLowerCase();
const dictionary=raw.map(([tag,zh,...aliases])=>({tag:tag!,zh:zh!,aliases,count:0}));
const byName=new Map<string,DictionaryEntry>();
for(const row of dictionary){
  for(const key of [row.tag,row.zh,...row.aliases])byName.set(norm(key),row);
}
export function canonical(text:string){
  return byName.get(norm(text))?.tag??norm(text);
}

// Adjacent swaps count as one spelling change. Restrict correction to short single tags.
function distance(a:string,b:string){
  if(Math.abs(a.length-b.length)>2||a.length>60||b.length>60)return 3;
  let last=Array.from({length:b.length+1},(_,i)=>i),prior=last;
  for(let i=1;i<=a.length;i++){
    const next=[i];
    for(let j=1;j<=b.length;j++){
      let score=Math.min(last[j]!+1,next[j-1]!+1,last[j-1]!+Number(a[i-1]!==b[j-1]));
      if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])score=Math.min(score,prior[j-2]!+1);
      next.push(score);
    }
    prior=last;last=next;
  }
  return last[b.length]!;
}
function score(v:string,key:string){
  if(!key)return 1;
  const label=norm(v);
  if(key===label)return 0;
  if(label.startsWith(key))return 1;
  if(label.includes(key))return 2;
  if(key.length>=3){
    const d=distance(label,key);
    if(d<=(key.length>5?2:1))return d+2;
  }
  return 99;
}

export function search(query:string,limit=15,counts:ReadonlyMap<string,number>=new Map()){
  const key=norm(query);
  return dictionary.map(row=>({
    row:{...row,count:counts.get(row.tag)??0},
    rank:Math.min(...[row.tag,row.zh,...row.aliases].map(k=>score(k,key))),
  })).filter(hit=>hit.rank<99).sort((a,b)=>a.rank-b.rank || b.row.count-a.row.count)
    .slice(0,Math.max(1,Math.min(50,limit))).map(x=>({...x.row,aliases:[...x.row.aliases]}));
}
