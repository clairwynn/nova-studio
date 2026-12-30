import React, { useEffect, useRef, useState } from 'react';
import { useBlocker, useLocation, useNavigate } from 'react-router-dom';
import type { PluginDescriptor } from '@stelaxis/plugin-sdk';
import { Button, Modal } from '@stelaxis/ui';
import { cancelDesktopQuit, registerQuitPrompt } from '../lib/desktopBridge.js';

const preference = 'stelaxis.last-page.v3';
const basic = new Set(['/', '/settings', '/plugins']);
const isDirty = () => !!document.querySelector('[data-stelaxis-unsaved="true"]');

function remembered(path: string, plugins: PluginDescriptor[]) {
  if (basic.has(path)) return path;
  const id = /^\/p\/([a-z0-9.-]+)(?:\/|$)/.exec(path)?.[1];
  // Retain the plugin page only. A query or a subpath can carry a one-time action or local file.
  return id && plugins.some(p => p.manifest.id === id && p.enabled && p.status === 'active' && p.manifest.entry.client)
    ? '/p/' + id : '/';
}

export function RouteMemory({ ready, plugins }: { ready:boolean; plugins:PluginDescriptor[] }) {
  const navigate = useNavigate();
  const { pathname, search, hash, key } = useLocation();
  const first = useRef(true);
  const catalog = useRef(plugins);
  useEffect(() => { catalog.current = plugins; }, [plugins]);
  const [exit, setExit] = useState<{ resume: () => void }>();
  const block = useBlocker(({currentLocation, nextLocation}) =>
    (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search ||
      currentLocation.hash !== nextLocation.hash) && isDirty());

  useEffect(() => {
    if (!ready) return;
    try {
      if (first.current) {
        first.current = false;
        if (pathname === '/' && !search && !hash && key === 'default') {
          const target = remembered(localStorage.getItem(preference) ?? '/', catalog.current);
          if (target !== '/') { void navigate(target, {replace:true}); return; }
        }
      }
      const target = remembered(pathname, catalog.current);
      if (localStorage.getItem(preference) !== target) localStorage.setItem(preference, target);
    } catch { /* Storage can be disabled. Navigation must still work. */ }
  }, [ready, pathname, search, hash, key, navigate]);

  useEffect(() => {
    const remove = registerQuitPrompt(resume => {
      if (!isDirty()) return false;
      setExit({resume});
      return true;
    });
    const protect = (e: BeforeUnloadEvent) => {
      if (!isDirty()) return;
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload',protect);
    return () => { remove(); window.removeEventListener('beforeunload',protect); };
  }, []);

  function answer(leave: boolean) {
    if (exit) {
      setExit(undefined);
      if (leave) exit.resume(); else void cancelDesktopQuit();
      if (block.state === 'blocked') block.reset();
    } else if (block.state === 'blocked') {
      if (leave) block.proceed(); else block.reset();
    }
  }
  return <Modal open={!!exit || block.state === 'blocked'} title="有尚未保存的修改" dangerous onClose={() => answer(false)}>
    <p className="text-sm">离开后将放弃这次未保存的修改。</p>
    <div className="mt-5 flex justify-end gap-2">
      <Button data-stelaxis-cancel onClick={() => answer(false)}>取消</Button>
      <Button variant="danger" onClick={() => answer(true)}>{exit ? '继续退出' : '放弃并离开'}</Button>
    </div>
  </Modal>;
}
