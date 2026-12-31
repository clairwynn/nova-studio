import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect,it,vi} from 'vitest';
import {createTreeHarness,deferred,findNodes,textOf,tick,type CompFn} from './v31-doc01-harness.js';

const here=path.dirname(fileURLToPath(import.meta.url));

it('rejects incomplete numeric drafts on Ctrl+S and blur-click without blocking another settings scope',async()=>{
  const h=createTreeHarness();
  const keydown=new Set<(event:unknown)=>void>();
  vi.stubGlobal('document',{
    addEventListener:(_:string,fn:(event:unknown)=>void)=>keydown.add(fn),
    removeEventListener:(_:string,fn:(event:unknown)=>void)=>keydown.delete(fn),
  });
  const scopes=['alpha','beta'].map(scope=>({scope,title:scope,description:'',
    fields:[{key:'lr',label:'学习率',type:'number'}],values:{lr:0.1}}));
  const writes:{url:string;payload:unknown}[]=[];
  const ui=path.resolve(here,'../../../packages/ui/src');
  const components=h.evalMod(path.join(ui,'components.tsx'),{'./overlays.js':{hasActiveOverlay:()=>false}});
  const schema=h.evalMod(path.join(ui,'schemaForm.tsx'),{
    './components.js':components,'./InfoTooltip.js':{InfoTooltip:()=>null},
  });
  const {SettingsPage}=h.evalMod(path.resolve(here,'../src/pages/SettingsPage.tsx'),{
    '@tanstack/react-query':{
      useQueryClient:()=>({cancelQueries:async()=>{},setQueryData:()=>{}}),
      useQuery:()=>({data:{scopes},isLoading:false,isError:false}),
    },
    '@stelaxis/ui':{...components,...schema,hasActiveOverlay:()=>false},
    '../lib/api.js':{apiFetch:async(url:string,init:RequestInit)=>{
      const payload=JSON.parse(String(init.body)) as {lr:number};
      writes.push({url,payload});
      const target=scopes.find(s=>url.endsWith('/'+s.scope))!;
      target.values=payload;
      return {values:payload};
    }},
    '../lib/desktopBridge.js':{backgroundNotificationsEnabled:()=>false,isTauriDesktop:()=>false},
    '../lib/theme.js':{useTheme:()=>({setMode:()=>{}})},
    '../lib/toast.js':{useToast:()=>({toast:()=>{}})},
  }) as {SettingsPage:CompFn};
  const draw=()=>h.render(()=>h.jsx(SettingsPage,{}));
  const input=(index=0)=>findNodes(draw(),n=>n.type==='input'&&n.props.inputMode==='decimal')[index]!;
  const type=(value:string,index=0)=>{
    (input(index).props.onChange as (e:unknown)=>void)({target:{value}});
    expect(input(index).props.value).toBe(value);
  };
  const focus=(index:number)=>{
    const card=findNodes(draw(),n=>typeof n.props.onFocusCapture==='function')[index]!;
    (card.props.onFocusCapture as ()=>void)();
  };
  const shortcut=async()=>{
    for(const fn of keydown)fn({key:'s',ctrlKey:true,preventDefault:()=>{}});
    await tick();draw();
  };
  const clickSave=async()=>{
    const button=findNodes(draw(),n=>n.type==='button'&&textOf(n)==='保存')[0]!;
    await (button.props.onClick as ()=>Promise<void>)();
    draw();
  };
  try{
    focus(0);
    for(const part of ['1','1e','1e-'])type(part);
    expect(input().props['aria-invalid']).toBe(true);
    await shortcut();
    expect(writes).toEqual([]);
    expect(textOf(draw())).toContain('请输入完整的数字');
    (input().props.onBlur as ()=>void)();
    expect(input().props.value).toBe('1e-');
    await clickSave();
    expect(writes).toEqual([]);
    focus(1);type('0.05',1);await shortcut();
    expect(writes).toEqual([{url:'/api/core/settings/beta',payload:{lr:0.05}}]);
    focus(0);
    expect(input().props.value).toBe('1e-');
    for(const malformed of ['0x10','1e999','-','.']){
      type(malformed);
      await shortcut();
      expect(writes).toHaveLength(1);
    }
    for(const part of ['-','-.','-.2','-2e-','-2e-4'])type(part);
    expect(input().props['aria-invalid']).toBeUndefined();
    await shortcut();
    expect(writes[1]).toEqual({url:'/api/core/settings/alpha',payload:{lr:-0.0002}});
    type('0.');type('0.25');
    (input().props.onBlur as ()=>void)();
    await clickSave();
    expect(writes[2]).toEqual({url:'/api/core/settings/alpha',payload:{lr:0.25}});
    expect(writes).toHaveLength(3);
  }finally{h.unmount();vi.unstubAllGlobals();}
});

it('clears a reverted setting without dropping another draft or a new edit during save', async () => {
  const h = createTreeHarness();
  const fields = [
    { key: 'closeToTray', type: 'boolean', label: '托盘', defaultValue: true },
    { key: 'secondary', type: 'boolean', label: '提示', defaultValue: true },
    { key: 'name', type: 'text', label: '名称' },
    { key: 'optional', type: 'text', label: '备注' },
  ];
  const scope = { scope: 'core', title: '通用', description: '', fields, values: { closeToTray: false, name: 'initial' } };
  const writes: Record<string, unknown>[] = [];
  const pending = deferred<void>();
  const ui = path.resolve(here, '../../../packages/ui/src');
  const components = h.evalMod(path.join(ui, 'components.tsx'), { './overlays.js': { hasActiveOverlay: () => false } });
  const schema = h.evalMod(path.join(ui, 'schemaForm.tsx'), {
    './components.js': components, './InfoTooltip.js': { InfoTooltip: () => null },
  });
  const { SettingsPage } = h.evalMod(path.resolve(here, '../src/pages/SettingsPage.tsx'), {
    '@tanstack/react-query': {
      useQueryClient: () => ({ cancelQueries: async () => {}, setQueryData: () => {} }),
      useQuery: () => ({ data: { scopes: [scope] }, isLoading: false, isError: false }),
    },
    '@stelaxis/ui': { ...components, ...schema, hasActiveOverlay: () => false },
    '../lib/api.js': { apiFetch: async (_url: string, init: RequestInit) => {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push(patch);
      await pending.promise;
      Object.assign(scope.values, patch);
      return { values: scope.values };
    } },
    '../lib/desktopBridge.js': { backgroundNotificationsEnabled: () => false, isTauriDesktop: () => false },
    '../lib/theme.js': { useTheme: () => ({ setMode: () => {} }) },
    '../lib/toast.js': { useToast: () => ({ toast: () => {} }) },
  }) as { SettingsPage: CompFn };
  const draw = () => h.render(() => h.jsx(SettingsPage, {}));
  const toggle = (label: string) => {
    const control = findNodes(draw(), n => n.props.role === 'switch' && n.props['aria-label'] === label)[0]!;
    (control.props.onClick as () => void)();
  };
  const setName = (value: string, index = 0) => {
    const input = findNodes(draw(), n => n.type === 'input' && n.props.type === 'text')[index]!;
    (input.props.onChange as (e: unknown) => void)({ target: { value } });
  };
  const expectGuard = (active: boolean) => {
    const view = draw();
    const page = findNodes(view, n => 'data-stelaxis-unsaved' in n.props)[0]!;
    expect(page.props['data-stelaxis-unsaved']).toBe(active);
    expect(textOf(view).includes('未保存')).toBe(active);
  };
  const save = () => {
    const button = findNodes(draw(), n => n.type === 'button' && textOf(n) === '保存')[0]!;
    return (button.props.onClick as () => Promise<void>)();
  };
  try {
    expectGuard(false);
    for (const label of ['托盘', '提示']) {
      toggle(label);
      expectGuard(true);
      toggle(label);
      expectGuard(false);
    }
    setName('temporary', 1);
    expectGuard(true);
    setName('', 1);
    expectGuard(false);
    setName('draft');
    toggle('托盘');
    toggle('托盘');
    expectGuard(true);
    setName('initial');
    expectGuard(false);
    toggle('托盘');
    const inFlight = save();
    expect(writes).toEqual([{ closeToTray: true }]);
    toggle('托盘');
    pending.resolve();
    await inFlight;
    expectGuard(true);
    await save();
    expect(writes).toEqual([{ closeToTray: true }, { closeToTray: false }]);
    expectGuard(false);
    toggle('托盘');
    const repeated = save();
    toggle('托盘');
    toggle('托盘');
    toggle('提示');
    toggle('提示');
    await repeated;
    expect(writes[2]).toEqual({ closeToTray: true });
    expectGuard(false);
  } finally {
    pending.resolve();
    h.unmount();
  }
});
