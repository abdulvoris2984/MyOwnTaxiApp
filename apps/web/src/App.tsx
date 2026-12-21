import { lazy, Suspense, useEffect } from "react";
import { Navigate, Route, Routes } from "react-router";
import { AuthGate } from "./auth/AuthGate";
import { bootstrapSession } from "./auth/session";
import { HOME_BY_ROLE, hostRole } from "./lib/hosts";
import { Launcher } from "./pages/Launcher";
import { LoginScreen } from "./pages/LoginScreen";

// Code-splitting по экранам (Фаза 15): тяжёлая карта MapLibre и dev-панель грузятся отдельными чанками
const PassengerScreen = lazy(() => import("./pages/PassengerScreen").then((m) => ({ default: m.PassengerScreen })));
const DriverHome = lazy(() => import("./pages/driver/DriverHome").then((m) => ({ default: m.DriverHome })));
const DriverOnboarding = lazy(() =>
  import("./pages/driver/DriverOnboarding").then((m) => ({ default: m.DriverOnboarding })),
);
const DriverStatus = lazy(() => import("./pages/driver/DriverStatus").then((m) => ({ default: m.DriverStatus })));
const AdminQueue = lazy(() => import("./pages/admin/AdminQueue").then((m) => ({ default: m.AdminQueue })));
const AdminDriverCard = lazy(() =>
  import("./pages/admin/AdminDriverCard").then((m) => ({ default: m.AdminDriverCard })),
);
const SessionsScreen = lazy(() => import("./pages/SessionsScreen").then((m) => ({ default: m.SessionsScreen })));
const ShareTripPage = lazy(() => import("./pages/ShareTripPage").then((m) => ({ default: m.ShareTripPage })));
const SimScreen = lazy(() => import("./pages/SimScreen").then((m) => ({ default: m.SimScreen })));
const DevScreen = lazy(() => import("./pages/DevScreen").then((m) => ({ default: m.DevScreen })));

/** На ролевом хосте (driver.localhost…) корень ведёт в раздел роли, на обычном localhost — лаунчер. */
function Home() {
  const role = hostRole();
  return role ? <Navigate to={HOME_BY_ROLE[role]} replace /> : <Launcher />;
}

function PageFallback() {
  return (
    <div style={{ padding: 24, textAlign: "center" }} className="muted">
      Загружаю экран…
    </div>
  );
}

export function App() {
  // При загрузке спрашиваем сервер, есть ли сессия: refresh-cookie уйдёт сам (StrictMode вызовет дважды — single-flight)
  useEffect(() => {
    void bootstrapSession();
  }, []);

  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<LoginScreen />} />
        <Route
          path="/passenger"
          element={
            <AuthGate requireRole="passenger" screen="passenger">
              <PassengerScreen />
            </AuthGate>
          }
        />
        <Route
          path="/driver"
          element={
            <AuthGate screen="driver">
              <DriverHome />
            </AuthGate>
          }
        />
        <Route
          path="/driver/onboarding/:step"
          element={
            <AuthGate screen="driver">
              <DriverOnboarding />
            </AuthGate>
          }
        />
        <Route
          path="/driver/status"
          element={
            <AuthGate requireRole="driver" screen="driver">
              <DriverStatus />
            </AuthGate>
          }
        />
        <Route
          path="/admin"
          element={
            <AuthGate requireRole="admin" screen="admin">
              <AdminQueue />
            </AuthGate>
          }
        />
        <Route
          path="/admin/drivers/:userId"
          element={
            <AuthGate requireRole="admin" screen="admin">
              <AdminDriverCard />
            </AuthGate>
          }
        />
        <Route
          path="/account/sessions"
          element={
            <AuthGate>
              <SessionsScreen />
            </AuthGate>
          }
        />
        <Route path="/share/:token" element={<ShareTripPage />} />
        <Route path="/sim" element={<SimScreen />} />
        <Route path="/dev" element={<DevScreen />} />
        <Route path="*" element={<Home />} />
      </Routes>
    </Suspense>
  );
}
