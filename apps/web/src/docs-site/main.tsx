import { createRoot } from 'react-dom/client';
import { LocaleProvider } from '../i18n.tsx';
import { DocsApp } from './DocsApp.tsx';

createRoot(document.getElementById('root')!).render(
  <LocaleProvider>
    <DocsApp />
  </LocaleProvider>,
);
