import { defineConfig, loadEnv } from 'vite';
import { kiwoom } from './server/plugin.ts';

// KIWOOM_* from .env go to the local server only; Vite exposes nothing but VITE_* to the page.
export default defineConfig(({ mode }) => ({
  plugins: [kiwoom(loadEnv(mode, process.cwd(), 'KIWOOM_'))],
  server: { host: 'localhost' },
  preview: { host: 'localhost' },
}));
