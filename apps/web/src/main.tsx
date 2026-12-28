import { finishLaunch } from './lib/launch.js';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App.js';
import { EventStreamProvider } from './lib/eventStream.js';
import { installPluginHostGlobals } from './lib/pluginHost.js';
import { ThemeProvider } from './lib/theme.js';
import { ToastProvider } from './lib/toast.js';
import './index.css';

installPluginHostGlobals();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

const router = createBrowserRouter([{ path: '*', element: <App /> }]);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <EventStreamProvider>
          <ThemeProvider>
            <RouterProvider router={router} />
          </ThemeProvider>
        </EventStreamProvider>
      </ToastProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);

finishLaunch();
