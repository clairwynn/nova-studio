import {expect,it,vi} from 'vitest';
import {bindCaptionKeys} from '../src/captionKeys.js';

const state=vi.hoisted(()=>({top:null as unknown}));
vi.mock('@stelaxis/ui',()=>({isTopOverlay:(node:unknown)=>!!node&&node===state.top}));

it('claims editor shortcuts before the window bubble guard only while the drawer is topmost',()=>{
  const captures=new Set<(event:KeyboardEvent)=>void>();
  const target={
    addEventListener:(_name:string,listener:(event:KeyboardEvent)=>void,capture:boolean)=>{
      if(capture)captures.add(listener);
    },
    removeEventListener:(_name:string,listener:(event:KeyboardEvent)=>void,capture:boolean)=>{
      if(capture)captures.delete(listener);
    },
  } as unknown as Window;
  const panel={},backdrop={};
  const content={closest:(selector:string)=>selector.endsWith('> aside')?panel:backdrop} as unknown as HTMLElement;
  const save=vi.fn(),next=vi.fn();
  const remove=bindCaptionKeys(target,{content,save,next});
  function key(options:Partial<KeyboardEvent>={}){
    const event={key:'s',ctrlKey:true,defaultPrevented:false,...options,
      preventDefault(){event.defaultPrevented=true;}};
    for(const capture of captures)capture(event as KeyboardEvent);
    const claimed=event.defaultPrevented;
    if(event.ctrlKey)event.preventDefault();
    return claimed;
  }
  state.top=panel;
  expect(key()).toBe(true);
  expect(key({ctrlKey:false,metaKey:true,key:'S'})).toBe(true);
  expect(save).toHaveBeenCalledTimes(2);
  for(const ignore of [{repeat:true},{isComposing:true},{keyCode:229},{shiftKey:true},{altKey:true},{defaultPrevented:true}])
    key(ignore);
  key({key:'ArrowRight',ctrlKey:false,altKey:true});
  expect(next).toHaveBeenCalledOnce();
  state.top={};
  expect(key()).toBe(false);
  key({key:'ArrowRight',ctrlKey:false,altKey:true});
  expect(next).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledTimes(2);
  remove();
  expect(captures.size).toBe(0);
});
