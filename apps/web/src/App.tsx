import { Route, Routes } from "react-router";
import { DriverScreen } from "./pages/DriverScreen";
import { Launcher } from "./pages/Launcher";
import { PassengerScreen } from "./pages/PassengerScreen";
import { RolePage } from "./pages/RolePage";
import { SimScreen } from "./pages/SimScreen";

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Launcher />} />
      <Route path="/passenger" element={<PassengerScreen />} />
      <Route path="/driver" element={<DriverScreen />} />
      <Route path="/sim" element={<SimScreen />} />
      <Route path="/dev" element={<RolePage screen="dev" />} />
      <Route path="*" element={<RolePage screen="dev" />} />
    </Routes>
  );
}
