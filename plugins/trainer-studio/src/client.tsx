import type { PluginClientModule } from '@stelaxis/plugin-sdk';
import { Workspace } from './workbench/Workspace.js';

export default { Page: Workspace } satisfies PluginClientModule;
