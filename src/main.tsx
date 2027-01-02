import './polyfills';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

// Register Service Worker safely (older Smart TV WebViews may fail or lack full SW support)
try {
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    registerSW({ immediate: true });
  }
} catch {
  // Ignore SW registration failure on unsupported browsers
}

// Ensure only one video/audio plays at a time across the entire app
if (typeof document !== 'undefined') {
  document.addEventListener(
    'play',
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLMediaElement)) return;
      // Do not interfere with local live camera/screen capture preview streams
      if ('srcObject' in target && target.srcObject) return;
      const allMedia = document.querySelectorAll('video, audio');
      for (let i = 0; i < allMedia.length; i += 1) {
        const el = allMedia[i];
        if (el === target || !(el instanceof HTMLMediaElement)) continue;
        if (el.paused) continue;
        if ('srcObject' in el && el.srcObject) continue;
        // If a muted inline preview starts while an unmuted video is already playing, pause the preview
        if (target.muted && !el.muted) {
          try {
            target.pause();
          } catch {
            // ignore
          }
          return;
        }
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
    },
    true
  );
}

createRoot(document.getElementById('root')!).render(<App />);
