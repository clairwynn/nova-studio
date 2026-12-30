import type { CatalogBranch,CatalogFile,CatalogFiles,CatalogModel,CatalogQuery,CatalogSearch } from './catalogTypes.js';
import { catalogTransport,CatalogError,origins } from './catalogTransport.js';
import { array,buildTree,cleanFile,commit,decorateFile,guessKind,object,repoId,sha,size,text } from './catalogFormat.js';
import { validateRevision } from './urlGuard.js';

type Transport=ReturnType<typeof catalogTransport>;
const hfRepo=(repo:string)=>origins.hf+'/api/models/'+repo;
const msRepo=(repo:string)=>origins.modelscope+'/api/v1/models/'+repo;
const gated=(data:Record<string,unknown>)=>data.private===true||data.gated===true||
  data.gated==='manual'||data.gated==='auto'||data.Private===true||data.Gated===true||data.Visibility===1;

function rows(data:unknown,key:string):unknown[]{
  if(!Array.isArray(data))throw new CatalogError(422,'源站缺少'+key+'列表');
  return data;
}

export async function lookupHub(net:Transport,query:CatalogSearch,token?:string,signal?:AbortSignal){
  const {source,q,limit}=query;
  let raw:unknown[];
  if(source==='hf'){
    const url=new URL(origins.hf+'/api/models');
    url.searchParams.set('search',q);
    url.searchParams.set('limit',String(limit));
    for(const key of ['id','private','gated','pipeline_tag','tags','sha'])url.searchParams.append('expand',key);
    raw=rows((await net.json(url,token,signal)).data,'模型');
  }else{
    const url=new URL(origins.modelscope+'/api/v1/dolphin/models');
    const {data}=await net.json(url,token,signal,{PageSize:limit,PageNumber:1,SortBy:'GmtModified',Target:q,SingleCriterion:[]});
    const envelope=object(data);
    raw=rows(object(object(envelope.Data).Model).Models??object(envelope.Data).Models,'模型');
  }
  return raw.flatMap((v):CatalogModel[]=>{
    const item=object(v);
    const repo=source==='hf'?repoId(item.id??item.modelId):repoId(item.ModelId??(text(item.Path)+'/'+text(item.Name)));
    if(!repo)return [];
    const labels=[repo,text(item.pipeline_tag),text(item.Type),...array(item.tags??item.Tags).map(text)].join(' ');
    const kind=guessKind(labels);
    if(query.kind&&kind&&kind!==query.kind)return [];
    return [{source,repo,name:(text(item.ChineseName??item.DisplayName)||repo).slice(0,160),requiresAuth:gated(item),
      kind,revision:commit(item.sha??item.Revision)}];
  }).slice(0,limit);
}

function refs(data:unknown){
  const root=object(data),envelope=object(root.Data??data),nested=object(envelope.RevisionMap??envelope);
  const list=[...array(nested.branches??nested.Branches),...array(nested.tags??nested.Tags)];
  const found:CatalogBranch[]=[];
  for(const raw of list){
    const item=object(raw);
    try{
      const title=text(item.name??item.Name??item.Revision??raw);
      if(!title)continue;
      const name=validateRevision(title);
      if(!found.some(branch=>branch.name===name))found.push({name,commit:commit(item.targetCommit??item.CommitId??item.RevisionId)});
    }catch{/* Skip malformed upstream references. */}
  }
  return found.slice(0,300);
}

export async function listHub(net:Transport,query:CatalogQuery,token?:string,signal?:AbortSignal):Promise<CatalogFiles>{
  const repo=repoId(query.repo);
  if(!repo)throw new CatalogError(400,'模型仓库格式无效');
  const hf=query.source==='hf';
  const revision=validateRevision(query.revision??(hf?'main':'master'));
  const base=hf?hfRepo(repo):msRepo(repo);
  const metaUrl=new URL(hf?(revision==='main'?base:base+'/revision/'+encodeURIComponent(revision)):base);
  if(!hf)metaUrl.searchParams.set('Revision',revision);
  const {data,headers}=await net.json(metaUrl,token,signal);
  const meta=object(hf?data:object(data).Data);
  const requiresAuth=gated(meta);
  const frozen=commit(meta.sha??meta.CommitId??headers.get('x-repo-commit'));
  if(query.strict&&hf&&(!frozen||!/^[a-f0-9]{40}$/.test(frozen)||
    /^[a-f0-9]{40}$/i.test(revision)&&frozen!==revision.toLowerCase()))
    throw new CatalogError(409,'Hugging Face 源站未确认指定提交');
  if(query.strict&&typeof meta.id==='string'&&repoId(meta.id).toLowerCase()!==repo.toLowerCase())
    throw new CatalogError(409,'源站返回了其他仓库');
  const branchUrl=new URL(base+(hf?'/refs':'/revisions'));
  let branches:CatalogBranch[]=[];
  try{branches=refs((await net.json(branchUrl,token,signal)).data);}
  catch(error){signal?.throwIfAborted();if(!(error instanceof CatalogError)||error.status!==404)throw error;}
  const branchCommit=branches.find(branch=>branch.name===revision)?.commit;
  if(query.strict&&!hf&&frozen&&branchCommit&&frozen!==branchCommit)
    throw new CatalogError(409,'ModelScope 元数据和版本目录来自不同提交');
  if(!branches.some(v=>v.name===revision))branches.unshift({name:revision,commit:frozen});
  const resolvedCommit=frozen??(!hf?branchCommit:undefined);
  const treeUrl=new URL(base+(hf?'/tree/'+encodeURIComponent(frozen??revision):'/repo/files'));
  if(hf)treeUrl.searchParams.set('recursive','true');
  else{treeUrl.searchParams.set('Revision',revision);treeUrl.searchParams.set('Recursive','true');}
  const files:CatalogFile[]=[];
  const seen=new Set<string>();
  let next:URL|undefined=treeUrl;
  for(let page=0;next&&page<12;page++){
    const batch=await net.json(next,token,signal);
    const treeCommit=batch.headers.get('x-repo-commit');
    if(query.strict&&treeCommit&&resolvedCommit&&treeCommit.toLowerCase()!==resolvedCommit)
      throw new CatalogError(409,'目录响应来自其他提交');
    const raw=rows(hf?batch.data:object(object(batch.data).Data).Files,'文件');
    for(const candidate of raw){
      const entry=object(candidate);
      const type=text(entry.type??entry.Type).toLowerCase();
      if(type!=='file'&&type!=='blob')continue;
      const path=cleanFile(entry.path??entry.Path??entry.Name);
      if(!path)continue;
      const key=query.strict?path.toLowerCase():path;
      if(seen.has(key)){
        if(query.strict)throw new CatalogError(409,'源站目录含重复或大小写冲突的文件路径');
        continue;
      }
      if(files.length>=10_000)throw new CatalogError(422,'仓库文件过多，无法完整验证目录');
      seen.add(key);
      const lfs=object(entry.lfs);
      files.push(decorateFile({path,bytes:size(lfs.size??entry.size??entry.Size),
        sha256:sha(lfs.oid??lfs.sha256??entry.Sha256),requiresAuth}));
    }
    const link=/<([^>]+)>;\s*rel="?next"?/.exec(batch.headers.get('link')??'')?.[1];
    if(!hf||!link){next=undefined;break;}
    const following:URL=new URL(link,next);
    if(following.origin!==treeUrl.origin||following.pathname!==treeUrl.pathname||following.href===next.href)
      throw new CatalogError(422,'仓库分页指向无效目录');
    next=following;
  }
  if(next)throw new CatalogError(422,'仓库分页超出检查范围');
  return {source:query.source,repo,revision,commit:resolvedCommit,requiresAuth,branches,files,tree:buildTree(files)};
}
