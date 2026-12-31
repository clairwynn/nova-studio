import {isTopOverlay} from '@stelaxis/ui';

interface EditorKeys {
  content:HTMLElement|null;
  save:()=>void;
  previous?:()=>void;
  next?:()=>void;
}

// isTopOverlay expects the focusable panel, not the outer role="dialog" backdrop.
export function bindCaptionKeys(target:Window,options:EditorKeys){
  const handle=(event:KeyboardEvent)=>{
    if(event.repeat||event.defaultPrevented||event.isComposing||event.keyCode===229||event.shiftKey)return;
    const panel=options.content?.closest<HTMLElement>('[data-stelaxis-overlay] > aside');
    if(!panel||!isTopOverlay(panel))return;
    const command=event.ctrlKey||event.metaKey;
    const save=command&&!event.altKey&&event.key.toLowerCase()==='s';
    const step=event.altKey&&!command;
    const action=save?options.save:step&&event.key==='ArrowLeft'?options.previous:
      step&&event.key==='ArrowRight'?options.next:undefined;
    if(!action)return;
    event.preventDefault();
    action();
  };
  // The shell handles overlay shortcuts on the window's bubbling listener.
  target.addEventListener('keydown',handle,true);
  return ()=>target.removeEventListener('keydown',handle,true);
}
