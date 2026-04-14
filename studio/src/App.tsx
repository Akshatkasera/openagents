import React, { useEffect } from "react";
import AppRouter from "./router/AppRouter";
import { clearAllNativeAgentsData } from "@/utils/cookies";

const App: React.FC = () => {
  useEffect(() => {
    (window as any).clearNativeAgentsData = clearAllNativeAgentsData;
  }, []);

  return <AppRouter />;
};

export default App;
