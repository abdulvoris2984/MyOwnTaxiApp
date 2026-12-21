import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Toasts } from "./components/Toasts";
import { registerServiceWorker } from "./lib/pwa";
import { useAppStore } from "./stores/app";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/map.css";
import "./styles/geocoding.css";
import "./styles/auth.css";

// Тему ставим до первого рендера, чтобы не мигал светлый экран
document.documentElement.dataset.theme = useAppStore.getState().theme;
registerServiceWorker();

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 2_000, refetchOnWindowFocus: true } },
});

const root = document.getElementById("root");
if (!root) throw new Error("Нет элемента #root в index.html");

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
        <Toasts />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
