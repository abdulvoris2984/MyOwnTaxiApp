import { useEffect, useState } from "react";
import { applyPwaUpdate, getPwaState, promptPwaInstall, subscribePwa } from "../lib/pwa";

export function PwaBanner() {
  const [pwa, setPwa] = useState(getPwaState);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));

  useEffect(() => {
    const unsub = subscribePwa(() => setPwa(getPwaState()));
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      unsub();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  if (online && !pwa.updateReady && !pwa.canInstall) return null;

  return (
    <div
      style={{
        display: "flex",
        gap: 10,
        alignItems: "center",
        justifyContent: "center",
        padding: "6px 12px",
        background: !online ? "#7f1d1d" : "#1e293b",
        color: "#f8fafc",
        fontSize: 13,
      }}
    >
      {!online && <span>Нет сети — показан кэш интерфейса. Заказы и API требуют подключения.</span>}
      {pwa.updateReady && (
        <>
          <span>Доступна новая версия приложения</span>
          <button type="button" className="btn btn--accent" onClick={applyPwaUpdate}>
            Обновить
          </button>
        </>
      )}
      {pwa.canInstall && (
        <button type="button" className="btn" onClick={() => void promptPwaInstall()}>
          Установить PWA
        </button>
      )}
    </div>
  );
}
