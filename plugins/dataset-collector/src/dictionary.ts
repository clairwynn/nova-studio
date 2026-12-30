import type { DictionaryEntry } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import raw from './lexicon.json';

const norm=(v:string)=>v.trim().normalize('NFKC').replace(/\s+/g,'_').toLowerCase();
const safeTag=z.string().trim().min(1).max(120).transform(norm).refine(t=>!/[\x00-\x1f:~*]/.test(t));
const label=z.string().trim().min(1).max(120);
export const dictionaryInput=z.array(z.object({
  tag:safeTag,zh:label,aliases:z.array(label).max(24).default([]),
}).strict()).max(50_000);
type Row=z.output<typeof dictionaryInput>[number];
const seed:Row[]=raw.map(([tag,zh,...aliases])=>({tag:tag!,zh:zh!,aliases}));

// Adjacent swaps count as one spelling change.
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

function grams(text:string,n:number){
  const values=new Set<string>();
  for(let i=0;i<=text.length-n;i++)values.add(text.slice(i,i+n));
  return values;
}

function lowerBound(entries:string[], key:string){
  let first=0, end=entries.length;
  while(first<end){
    const middle=(first+end)>>>1;
    if(entries[middle]!<key)first=middle+1;
    else end=middle;
  }
  return first;
}

export function createDictionary(overrides:Row[]=[]) {
  const entries=new Map([...seed,...overrides].map(row=>[row.tag,row]));
  const lookup=new Map<string,Set<string>>();
  const inverted=new Map<string,Set<string>>();
  for(const row of entries.values()){
    for(const key of new Set([row.tag,row.zh,...row.aliases].map(norm))){
      const targets=lookup.get(key)??new Set<string>();
      targets.add(row.tag);lookup.set(key,targets);
      for(const gram of [...grams(key,1),...grams(key,2),...grams(key,3)]){
        const names=inverted.get(gram)??new Set<string>();
        names.add(key);inverted.set(gram,names);
      }
    }
  }
  const labels=[...lookup.keys()].sort();
  return {
    canonical(value:string){
      const key=norm(value);
      return entries.has(key)?key:lookup.get(key)?.values().next().value??key;
    },
    search(query:string,limit=15,counts:ReadonlyMap<string,number>=new Map()):DictionaryEntry[]{
      const key=norm(query);
      const ranks=new Map<string,number>();
      function rank(name:string,value:number){
        for(const tag of lookup.get(name)??[])ranks.set(tag,Math.min(ranks.get(tag)??Infinity,value));
      }
      if(!key){
        for(const tag of entries.keys())ranks.set(tag,1);
      }else{
        for(let i=lowerBound(labels,key);labels[i]?.startsWith(key);i++)rank(labels[i]!,labels[i]===key?0:1);
        const postings=[...grams(key,Math.min(3,key.length))].map(g=>inverted.get(g)??new Set<string>());
        const smallest=postings.reduce((a,b)=>a.size<=b.size?a:b);
        for(const name of smallest)if(name.includes(key))rank(name,2);
        if(key.length>=3){
          const candidates=new Set([...grams(key,2)].flatMap(g=>[...(inverted.get(g)??[])]));
          for(const name of candidates){
            if(name.includes(key))continue;
            const d=distance(name,key);
            if(d<=(key.length>5?2:1))rank(name,d+2);
          }
        }
      }
      return [...ranks].sort(([a,ap],[b,bp])=>ap-bp||(counts.get(b)??0)-(counts.get(a)??0))
        .slice(0,Math.max(1,Math.min(50,limit))).map(([tag])=>({...entries.get(tag)!,count:counts.get(tag)??0}));
    },
  };
}

export function parseDictionaryCsv(text:string){
  const clean=text.replace(/^\uFEFF/,'');
  const rows:string[][]=[];
  let row:string[]=[], field='', quoted=false;
  for(let i=0;i<clean.length;i++){
    const value=clean[i];
    if(value==='"'){
      if(quoted&&clean[i+1]==='"'){field+='"';i++;}
      else quoted=!quoted;
    }else if(!quoted&&(value===','||value==='\n')){
      row.push(field.replace(/\r$/,''));field='';
      if(value==='\n'){ if(row.some(Boolean))rows.push(row);row=[]; }
    }else field+=value;
  }
  if(quoted)throw new Error('CSV 含未闭合引号');
  if(row.length||field.trim())rows.push([...row,field.replace(/\r$/,'')]);
  const start=rows[0]?.[0]?.toLowerCase()==='tag'?1:0;
  return dictionaryInput.parse(rows.slice(start).map(([tag,zh,...aliases])=>({
    tag,zh,aliases:aliases.flatMap(a=>a.split('|')).map(a=>a.trim()).filter(Boolean),
  })));
}

const builtin=createDictionary();
export const canonical=builtin.canonical;
export const search=builtin.search;
