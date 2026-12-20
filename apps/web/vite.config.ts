import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Куда прокси Vite отправляет API-запросы (тот же адрес, что слушает npm run dev:api). */
const API_TARGET = process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // занят порт — упасть с понятной ошибкой, а не тихо уйти на 5174
    strictPort: true,
    // Каждая роль — на своём хосте (passenger.localhost, driver.localhost, driver2.localhost, admin.localhost):
    // cookie привязаны к хосту, поэтому у каждой роли своя сессия в одном браузере (ADR 0021)
    allowedHosts: [".localhost"],
    // API — через прокси на том же origin: refresh-cookie становится «своим» (first-party),
    // работает SameSite=Strict и не нужен CORS. changeOrigin: false — API видит исходный Host вкладки
    proxy: {
      "/api": { target: API_TARGET, changeOrigin: false },
      "/socket.io": { target: API_TARGET, ws: true, changeOrigin: false },
      "/.well-known": { target: API_TARGET, changeOrigin: false },
      "/health": { target: API_TARGET, changeOrigin: false },
      "/docs": { target: API_TARGET, changeOrigin: false },
    },
  },
});
