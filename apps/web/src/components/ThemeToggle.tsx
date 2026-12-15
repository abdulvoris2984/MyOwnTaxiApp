import { useEffect } from "react";
import { useAppStore } from "../stores/app";

export function ThemeToggle() {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);

  // Тема = один атрибут на <html>; все цвета пересчитываются через CSS-переменные из tokens.css
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  return (
    <button type="button" className="btn" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
      {theme === "dark" ? "☀ Светлая" : "☾ Тёмная"}
    </button>
  );
}
