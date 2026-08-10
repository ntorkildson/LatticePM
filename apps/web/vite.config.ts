import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/**
 * The API base URL is read at runtime, not baked in.
 *
 * `VITE_LATTICE_API` sets the default, but `index.html` also reads a `?api=` query parameter and
 * `localStorage`, because one build is deployed against several servers — a laptop, the studio
 * box, an end-to-end run on a random port — and rebuilding to change a hostname is the kind of
 * friction that ends with someone hard-coding localhost.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { sourcemap: true },
});
