import React from 'react';
import { quiet } from './Controls.js';

export interface Point {x:number;y:number}
export interface PlotSeries {label:string;points:Point[];color:string}
export function downsample(points:Point[],budget=280){
  if(points.length<=budget||budget<4)return points;
  const bucket=Math.ceil((points.length-2)/Math.max(1,Math.floor((budget-2)/2)));
  const chosen=[points[0]!];
  for(let start=1;start<points.length-1;start+=bucket){
    const end=Math.min(start+bucket,points.length-1);
    let min=start,max=start;
    for(let i=start+1;i<end;i++){
      if(points[i]!.y<points[min]!.y)min=i;
      if(points[i]!.y>points[max]!.y)max=i;
    }
    chosen.push(points[Math.min(min,max)]!);
    if(min!==max)chosen.push(points[Math.max(min,max)]!);
  }
  chosen.push(points.at(-1)!);
  return chosen;
}
export function smooth(points:Point[],factor=0.15){
  let prior:number|undefined;
  return points.map(p=>{prior=prior===undefined?p.y:factor*p.y+(1-factor)*prior;return {x:p.x,y:prior};});
}
export function extent(points:Point[]){
  return points.reduce<[number,number]>((value,p)=>[Math.min(value[0],p.y),Math.max(value[1],p.y)],[Infinity,-Infinity]);
}
const short=(n:number)=>String(Number(n.toPrecision(4)));
export function SeriesPlot({series,title,log=false}:{series:PlotSeries[];title:string;log?:boolean}){
  const display=series.map(s=>({...s,points:s.points.filter(p=>!log||p.y>0)}));
  const all=display.flatMap(s=>s.points);
  if(!all.length)return <p className="px-3 py-8 text-center text-xs" style={quiet}>暂无{log?'正值':'实测数据'}</p>;
  const [y0,y1]=extent(all);
  const x0=all.reduce((n,p)=>Math.min(n,p.x),Infinity);
  const x1=all.reduce((n,p)=>Math.max(n,p.x),-Infinity);
  const transform=(n:number)=>log?Math.log10(n):n;
  const low=transform(y0), span=transform(y1)-low;
  const x=(n:number)=>32+(n-x0)/Math.max(1,x1-x0)*528;
  const y=(n:number)=>span===0?88:154-(transform(n)-low)/span*132;
  return <div className="space-y-2 min-w-0">
    <div className="flex flex-wrap justify-between gap-2 text-xs" style={quiet}>
      <strong>{title}</strong><span>纵轴 {short(y0)} – {short(y1)}{log?' · 对数':''}</span>
    </div>
    <svg aria-label={title} role="img" viewBox="0 0 580 177" className="w-full">
      <path d="M 32 22 V 154 H 560 M 32 88 H 560" fill="none" stroke="var(--stelaxis-border-strong)" vectorEffect="non-scaling-stroke"/>
      {display.map(s=>{
        const sampled=downsample(s.points);
        if(sampled.length===1)return <circle key={s.label} r="3" cx={x(sampled[0]!.x)} cy={y(sampled[0]!.y)} fill={s.color}/>;
        return <polyline key={s.label} points={sampled.map(p=>x(p.x).toFixed(2)+','+y(p.y).toFixed(2)).join(' ')}
          fill="none" stroke={s.color} strokeWidth="1.6" vectorEffect="non-scaling-stroke"/>;
      })}
    </svg>
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs" style={quiet}>
      {display.filter(s=>s.points.length).map(s=><span key={s.label} className="inline-flex items-center gap-2">
        <span className="w-3 border-t-2" style={{color:s.color}}/>{s.label}</span>)}
      <span className="ml-auto">步数 {x0} – {x1}</span>
    </div>
  </div>;
}
