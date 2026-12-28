import { useState } from 'react';
import { Button, Card, CardContent, CardHeader, CardTitle } from '@stelaxis/ui';
import type { PluginClientHost, PluginClientModule } from '@stelaxis/plugin-sdk';

function Page({ host, pluginId }: { host: PluginClientHost; pluginId: string }) {
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  async function checkStatus() {
    setBusy(true);
    try {
      const result = await host.fetchJson<{ ok: boolean; version: string }>(
        '/api/plugins/' + encodeURIComponent(pluginId) + '/status',
      );
      setStatus(result.ok ? '服务可用 · ' + result.version : '服务暂不可用');
    } catch {
      setStatus('暂时无法读取状态');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>插件状态</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <Button disabled={busy} onClick={() => void checkStatus()}>检查状态</Button>
        <p aria-live="polite">{status}</p>
      </CardContent>
    </Card>
  );
}

export default { Page } satisfies PluginClientModule;
