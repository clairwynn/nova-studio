import {expect,it} from 'vitest';
import {fetchPublicRelease,readPublicRelease} from '../src/candidateRelease.js';

const sha='a'.repeat(64);
const installer={name:'Stelaxis_3.10.0_x64-setup.exe',state:'uploaded',size:81,digest:'sha256:'+sha};
const release={draft:false,prerelease:false,tag_name:'v3.10.0',assets:[installer],html_url:'https://example.invalid/ignored'};

it('gets only stable release metadata without credentials and binds the exact installer',async()=>{
  const mock:typeof fetch = async (url,init)=>{
    expect(url).toBe('https://api.github.com/repos/clairwynn/nova-studio/releases/latest');
    expect(init).toMatchObject({method:'GET',redirect:'error',credentials:'omit'});
    return Response.json(release);
  };
  expect(await fetchPublicRelease('3.9.0',mock)).toMatchObject({newer:true,version:'3.10.0',
    url:'https://github.com/clairwynn/nova-studio/releases/tag/v3.10.0',installer:{size:81,sha256:sha}});
  expect(await fetchPublicRelease('3.10.0',mock)).toMatchObject({newer:false});
  expect(await fetchPublicRelease('3.11.0',async()=>new Response(null,{status:404}))).toBeNull();
});

it('rejects stale or unverified metadata and never treats missing hashes as a verified artifact',async()=>{
  for (const changes of [{draft:true},{prerelease:true},{tag_name:'bad/tag'},{tag_name:'v3.10.0-rc'}])
    expect(()=>readPublicRelease({...release,...changes},'3.0.0')).toThrow();
  for (const assets of [[installer,installer],[{...installer,name:'Stelaxis_13.10.0_x64-setup.exe'}],
    [{...installer,name:'Stelaxis_3.10.0_arm64-setup.exe'}],[{...installer,state:'archived'}]])
    expect(readPublicRelease({...release,assets},'3.0.0').installer).toBeNull();
  for(const digest of [null,'','sha256:00','md5:'+sha]) {
    const result=readPublicRelease({...release,assets:[{...installer,digest}]},'3.0.0');
    expect(result.installer?.sha256).toBeNull();
  }
  await expect(fetchPublicRelease('3.0.0',async()=>new Response('x'.repeat(1024*1024+1)))).rejects.toThrow('过大');
});
