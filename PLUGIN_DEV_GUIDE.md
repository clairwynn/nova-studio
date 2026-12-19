# 动态热插拔插件开发指南（PLUGIN_DEV_GUIDE）

Nova Studio 2.0 支持在**不重启、不重新编译主客户端**的情况下，运行时扫描、安装（本地目录或 `.zip`）、启用、停用、热重载与卸载插件。

---

## 1. 最小插件目录结构

```text
my-awesome-plugin/
├── nova.plugin.json        # 必填：插件清单（经 Zod 严格校验）
├── dist/
│   ├── server.mjs          # 后端 ESM 入口（可选，导出 default defineServerPlugin）
│   └── client.mjs          # 前端 ESM 入口（可选，导出 default { Page, TopbarWidget }）
└── src/
    ├── server.ts
    └── client.tsx
```

## 2. 编写 `nova.plugin.json`

```json
{
  "id": "team.my-trainer",
  "name": "我的自定义训练引擎",
  "version": "1.0.0",
  "apiVersion": "1",
  "category": "training-engine",
  "description": "接入团队自研训练脚本或 musubi-tuner",
  "entry": {
    "server": "./dist/server.mjs",
    "client": "./dist/client.mjs"
  },
  "contributes": {
    "navItems": [
      { "id": "home", "label": "我的工具", "path": "/p/team.my-trainer", "icon": "Wrench", "order": 60, "section": "workspace" }
    ],
    "topbarWidget": false,
    "settings": [
      { "key": "apiKey", "label": "外部服务密钥", "type": "password", "secret": true }
    ]
  },
  "permissions": ["network.remote"]
}
```

## 3. 编写后端入口（`src/server.ts`）

所有注册的资源（路由、定时器、事件订阅、能力提供器）均会自动挂入 `ctx.subscriptions`，插件停用或热重载时由微内核 100% 自动回收：

```ts
import { defineServerPlugin } from '@nova/plugin-sdk';

export default defineServerPlugin({
  activate(ctx) {
    ctx.registerRoute({
      method: 'GET',
      path: '/hello',
      handler: () => ({ body: { ok: true, message: 'Hello from hot plugin!' } }),
    });
  },
  deactivate() {
    // 可选额外清理逻辑
  },
});
```

## 4. 编写前端入口（`src/client.tsx`）

插件前端可直接按标准 React TSX 写法导入 `react`、`@nova/ui` 与 `lucide-react`；运行 `pnpm build:plugins` 时会自动映射至宿主全局 `globalThis.__NOVA_HOST__`，产出的 `dist/client.mjs` 仅数 KB 且与宿主共享单一 React 实例与苹果极简主题：

```tsx
import React from 'react';
import { Button, Card, CardContent } from '@nova/ui';
import type { PluginClientHost } from '@nova/plugin-sdk';

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => (
  <div className="max-w-4xl mx-auto p-7">
    <Card elevated>
      <CardContent className="space-y-3">
        <h1 className="text-lg font-semibold">自定义热插拔页面</h1>
        <Button
          variant="primary"
          onClick={async () => {
            const res = await host.fetchJson<{ message: string }>(`/api/plugins/${pluginId}/hello`);
            host.toast('success', res.message);
          }}
        >
          调用插件后端接口
        </Button>
      </CardContent>
    </Card>
  </div>
);

export default { Page };
```

## 5. 热安装与调试

1. **内置开发**：直接放在 `plugins/<your-dir>/`，执行 `pnpm build:plugins`，在客户端「插件中心」点击「扫描目录」或对目标插件点「热重载」。
2. **外部热装**：将含 `nova.plugin.json` 与 `dist/` 的文件夹打包为 `.zip`，在客户端「插件中心」点击 **「导入 .zip 插件」** 或 **「从文件夹安装」**，立即激活生效。
