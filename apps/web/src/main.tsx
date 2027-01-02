import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { IconTooltip } from './components/IconTooltip';
import { initDesktopSafeArea } from './utils/desktopSafeArea';

initDesktopSafeArea();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <IconTooltip />
  </StrictMode>,
);
