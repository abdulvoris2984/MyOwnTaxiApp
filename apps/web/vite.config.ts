import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // занят порт — упасть с понятной ошибкой, а не тихо уйти на 5174 (тогда CORS на API не пустит)
    strictPort: true,
  },
});
