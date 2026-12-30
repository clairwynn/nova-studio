import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ui from '@stelaxis/ui';
import type { PluginClientModule } from '@stelaxis/plugin-sdk';
import { HOST_ICONS } from './pluginIcons.js';

declare global {
  // eslint-disable-next-line no-var
  var __STELAXIS_HOST__: ReturnType<typeof makePluginRuntimeGlobals> | undefined;
}

export function makePluginRuntimeGlobals() {
  return { React, jsxRuntime, ReactDOM, ui, icons: HOST_ICONS, defineClientPlugin: (mod: PluginClientModule) => mod };
}
