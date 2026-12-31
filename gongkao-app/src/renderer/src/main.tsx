import React from 'react';
import ReactDOM from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installFlushBridge } from './lib/flushRegistry';
import { I18nProvider } from './lib/i18n';
import { App } from './App';
import './styles/global.css';
import 'katex/dist/katex.min.css';

installFlushBridge();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
