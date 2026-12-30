import {z} from 'zod';
import {CatalogError,catalogTransport} from './catalogTransport.js';
import {checkPublicPayload,isDeployable,isWeights,maxCatalogConfigBytes,probeCatalogWeight,proveSafetensors,readSmallFile} from './catalogProofFiles.js';
import {civitaiModelId,exactCivitaiUrl,openCatalogListing,openCatalogProof,withCatalogAuthorization} from './catalogProofSource.js';
import type {CatalogSource} from './catalogTypes.js';
import type {CatalogFileReadRequest,CatalogFileReadResult,CatalogListQuery,CatalogProofOptions,CatalogVerificationListing} from './catalogProofTypes.js';

type Transport=ReturnType<typeof catalogTransport>;
const id=z.string().regex(/^[1-9][0-9]{0,11}$/);
const query=z.object({source:z.enum(['hf','modelscope','civitai']),repo:z.string().min(1).max(200),
  revision:z.string().min(1).max(128),requiresAuth:z.boolean().optional()}).strict();
const file=query.extend({filename:z.string().min(1).max(512),fileId:id.optional()});
const request=z.object({selection:file,expectedSnapshotSha256:z.string().regex(/^[a-f0-9]{64}$/)});
const read=z.discriminatedUnion('kind',[
  request.extend({kind:z.literal('access')}).strict(),
  request.extend({kind:z.literal('header')}).strict(),
  request.extend({kind:z.literal('small'),limit:z.number().int().positive().max(maxCatalogConfigBytes)}).strict(),
]);

export function createCatalogReviewOps(net:Transport,credential:(source:CatalogSource)=>string,secrets:()=>string[]){
  async function listCatalogFiles(selection:CatalogListQuery,options:CatalogProofOptions={}):Promise<CatalogVerificationListing>{
    const {signal}=options,args=query.parse(selection);
    const {tree,authorized,snapshotSha256}=await openCatalogListing(net,args,credential,signal);
    const files=tree.files.map(row=>({path:row.path,bytes:row.bytes,sha256:row.sha256,
      fileId:row.fileId,requiresAuth:authorized||row.requiresAuth,
      sourceUrl:tree.source==='civitai'&&row.fileId?exactCivitaiUrl(tree.revision,row.fileId):undefined}));
    const result={source:tree.source,repo:tree.repo,revision:tree.revision,commit:tree.commit,
      snapshotSha256,requiresAuth:authorized,files};
    checkPublicPayload(result,secrets());
    signal?.throwIfAborted();
    return result;
  }

  async function readCatalogFile(input:CatalogFileReadRequest,options:CatalogProofOptions={}):Promise<CatalogFileReadResult>{
    const {signal}=options,args=read.parse(input);
    const scope=await openCatalogProof(net,{kind:'file',location:args.selection,
      expectedSnapshotSha256:args.expectedSnapshotSha256},credential,signal);
    const source=scope.locate(args.selection.filename);
    if(!isDeployable(source.path))throw new CatalogError(422,'该文件格式不适用于云端训练核验');
    const commit=scope.tree.commit;
    let result:CatalogFileReadResult;
    if(isWeights(source.path)){
      if(args.kind==='small')throw new CatalogError(422,'禁止通过小文件接口读取权重');
      const proof=await (args.kind==='header'?proveSafetensors:probeCatalogWeight)(net,scope,source,signal);
      result={commit,file:proof};
    }else{
      if(args.kind==='header')throw new CatalogError(422,'文件不是 SafeTensors 权重');
      const {proof,buffer,json}=await readSmallFile(net,scope,source,signal,args.kind==='small'?args.limit:undefined);
      result={commit,file:proof};
      if(args.kind==='small'){
        const known=secrets().map(value=>value.trim()).filter(value=>value.length>=4);
        if(known.some(value=>buffer.includes(Buffer.from(value))||buffer.includes(Buffer.from(encodeURIComponent(value)))))
          throw new CatalogError(422,'源站文件含无法返回的凭据');
        if(json)checkPublicPayload(json,known);
        result.raw=buffer;
      }
    }
    await scope.confirm();
    checkPublicPayload({commit,file:result.file},secrets());
    signal?.throwIfAborted();
    return result;
  }

  async function resolveCivitaiModelForVersion(version:string,requiresAuth:boolean,options:CatalogProofOptions={}){
    const revision=id.parse(version),authorized=z.boolean().parse(requiresAuth);
    const {signal}=options;
    const {value}=await withCatalogAuthorization('civitai',authorized,credential,
      token=>civitaiModelId(net,revision,signal,token));
    signal?.throwIfAborted();
    return value;
  }
  return {listCatalogFiles,readCatalogFile,resolveCivitaiModelForVersion};
}
