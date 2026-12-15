import { Route, Routes } from "react-router";
import { DevScreen } from "./pages/DevScreen";
import { DriverScreen } from "./pages/DriverScreen";
import { Launcher } from "./pages/Launcher";
import { PassengerScreen } from "./pages/PassengerScreen";
import { SimScreen } from "./pages/SimScreen";

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Launcher />} />
      <Route path="/passenger" element={<PassengerScreen />} />
      <Route path="/driver" element={<DriverScreen />} />
      <Route path="/sim" element={<SimScreen />} />
      <Route path="/dev" element={<DevScreen />} />
      <Route path="*" element={<DevScreen />} />
    </Routes>
  );
}
