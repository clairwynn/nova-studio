import type { ReactNode } from 'react';
import type { PluginDescriptor, PluginGroupSummary, SidebarNavItem } from '@stelaxis/plugin-sdk';
import type { PluginCompatibility } from '../lib/hostDiscovery.js';

interface HostPlugins {
  plugins: PluginDescriptor[];
  groups?: PluginGroupSummary[];
  pluginsLoading?: boolean;
  pluginsError?: string | null;
}

export interface DashboardPageProps extends HostPlugins {
  environment?: ReactNode;
  navigation?: SidebarNavItem[];
  onRetryPlugins?: () => void;
}

export interface PluginsPageProps extends HostPlugins {
  compatibility?: Readonly<Record<string, PluginCompatibility>>;
  onRefresh: () => void;
}
