import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Rutas relativas para que funcione tanto en localhost como en https://<usuario>.github.io/<repo>/
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    fs: {
      // Permite importar config/categories.json y config/fx_config.json desde la raíz del repositorio
      allow: ['..'],
    },
  },
});
