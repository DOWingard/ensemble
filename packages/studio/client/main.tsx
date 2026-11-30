import React from 'react';
import {createRoot} from 'react-dom/client';
import {setLogger} from '@ensemble/fx';
import {App} from './App';
import {clog} from './log';
import './styles.css';
// Last, so the marks of errors, warnings and agent activity hold over the component sheets imported through App.
import './theme.css';

// The audio effects log through the page's logger, so their failures reach the server log too.
setLogger(clog);

// Anything that escapes the error boundaries still reaches the server log.
window.addEventListener('error', (e) => {
  clog('error', 'window', 'uncaught error', {source: e.filename, line: e.lineno, col: e.colno}, e.error ?? e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  clog('error', 'window', 'unhandled promise rejection', {}, e.reason);
});

const root = document.getElementById('root');
if (!root) {
  clog('error', 'main', 'missing #root element; cannot start the client');
  throw new Error('missing #root element');
}
clog('info', 'main', 'client mounted', {userAgent: navigator.userAgent});
createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
