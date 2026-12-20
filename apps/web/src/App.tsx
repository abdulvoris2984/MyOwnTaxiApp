import { useEffect } from "react";
import { Navigate, Route, Routes } from "react-router";
import { AuthGate } from "./auth/AuthGate";
import { bootstrapSession } from "./auth/session";
import { HOME_BY_ROLE, hostRole } from "./lib/hosts";
import { AdminDriverCard } from "./pages/admin/AdminDriverCard";
import { AdminQueue } from "./pages/admin/AdminQueue";
import { DevScreen } from "./pages/DevScreen";
import { DriverHome } from "./pages/driver/DriverHome";
import { DriverOnboarding } from "./pages/driver/DriverOnboarding";
import { DriverStatus } from "./pages/driver/DriverStatus";
import { Launcher } from "./pages/Launcher";
import { LoginScreen } from "./pages/LoginScreen";
import { PassengerScreen } from "./pages/PassengerScreen";
import { SessionsScreen } from "./pages/SessionsScreen";
import { ShareTripPage } from "./pages/ShareTripPage";
import { SimScreen } from "./pages/SimScreen";

/** На ролевом хосте (driver.localhost…) корень ведёт в раздел роли, на обычном localhost — лаунчер. */
function Home() {
  const role = hostRole();
  return role ? <Navigate to={HOME_BY_ROLE[role]} replace /> : <Launcher />;
}

export function App() {
  // При загрузке спрашиваем сервер, есть ли сессия: refresh-cookie уйдёт сам (StrictMode вызовет дважды — single-flight)
  useEffect(() => {
    void bootstrapSession();
  }, []);

  return (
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
  );
}
