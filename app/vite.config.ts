import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// 5174, one along from the internal dashboard, so both can run at once.
export default defineConfig({
  plugins: [vue()],
  server: { port: 5174 },
});
