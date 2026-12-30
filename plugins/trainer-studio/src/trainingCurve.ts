import type { LossHistoryPoint,RunRecord } from '@stelaxis/plugin-sdk';

const bucketsLimit=64;
interface CurveBucket {key:number;points:LossHistoryPoint[]}
interface Curve {version:1;stride:number;first:LossHistoryPoint;buckets:CurveBucket[]}
type Metrics=RunRecord['metrics']&{studioCurve?:Curve};

function unique(points:readonly LossHistoryPoint[]){
  return [...new Map(points.map(point=>[point.step,point])).values()].sort((a,b)=>a.step-b.step);
}

function summarize(points:LossHistoryPoint[]){
  const candidates=unique(points);
  let low=candidates[0]!,high=low,bestValidation:LossHistoryPoint|undefined;
  for(const p of candidates){
    if(p.loss<low.loss)low=p;
    if(p.loss>high.loss)high=p;
    if(p.validationLoss!==undefined&&(bestValidation?.validationLoss===undefined||p.validationLoss<bestValidation.validationLoss))bestValidation=p;
  }
  return unique([low,high,candidates.at(-1)!,...(bestValidation?[bestValidation]:[])]);
}

function loadCurve(metrics:RunRecord['metrics']){
  const value=(metrics as Metrics).studioCurve;
  return value?.version===1&&Number.isSafeInteger(value.stride)&&value.stride>0&&
    Number.isSafeInteger(value.first?.step)&&Number.isFinite(value.first?.loss)&&Array.isArray(value.buckets)&&value.buckets.length<=bucketsLimit&&
    value.buckets.every(bucket=>Array.isArray(bucket?.points)&&bucket.points.length<=4)?value:undefined;
}

function add(curve:Curve,point:LossHistoryPoint):Curve{
  let stride=curve.stride;
  const offset=point.step-curve.first.step;
  if(offset<0)return curve;
  while(Math.floor(offset/stride)>=bucketsLimit)stride*=2;
  const group=(p:LossHistoryPoint)=>Math.floor((p.step-curve.first.step)/stride);
  let buckets:CurveBucket[];
  if(stride!==curve.stride){
    const compact=new Map<number,LossHistoryPoint[]>();
    for(const p of curve.buckets.flatMap(bucket=>bucket.points)){
      const key=group(p);
      const list=compact.get(key)??[];list.push(p);compact.set(key,list);
    }
    buckets=[...compact].map(([key,points])=>({key,points:summarize(points)}));
  }else buckets=[...curve.buckets];
  const key=group(point);
  const last=buckets.at(-1);
  if(last?.key===key)buckets[buckets.length-1]={key,points:summarize([...last.points,point])};
  else if(!last||key>last.key)buckets.push({key,points:[point]});
  return {version:1,stride,buckets,first:offset===0?point:curve.first};
}

export function updateTrainingCurve(metrics:RunRecord['metrics'],point:LossHistoryPoint):Metrics{
  let curve=loadCurve(metrics);
  if(!curve){
    const known=unique([...(metrics.lossHistory??[]),point]);
    const first=known[0]!;
    curve={version:1,stride:1,first,buckets:[]};
    for(const p of known)curve=add(curve,p);
  }else curve=add(curve,point);
  return {studioCurve:curve};
}

export function trainingHistory(metrics:RunRecord['metrics']){
  const curve=loadCurve(metrics);
  return curve?unique([curve.first,...curve.buckets.flatMap(bucket=>bucket.points),...(metrics.lossHistory??[])]):
    metrics.lossHistory??[];
}

export function hasTrainingSummary(metrics:RunRecord['metrics']){
  return (loadCurve(metrics)?.stride??1)>1;
}
