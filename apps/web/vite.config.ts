import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/**
 * The API base URL is read at runtime, not baked in.
 *
 * `VITE_LATTICE_API` sets the default, but `src/state/config.ts` resolves it at startup and a
 * `?api=` query parameter or a stored `localStorage` value outranks it, because one build is
 * deployed against several servers — a laptop, the studio box, an end-to-end run on a random port
 * — and rebuilding to change a hostname is the kind of friction that ends with someone
 * hard-coding localhost.
 *
 * There is deliberately no dev-server proxy: the client talks to the API cross-origin in
 * development exactly as it does in production, so CORS is exercised on every run rather than
 * discovered at deploy time.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { sourcemap: true },
});
