import React, { useContext, useEffect } from "react";
import { Routes, Route } from "react-router-dom";
import { NativeAgentsContext } from "@/context/NativeAgentsProvider";
import { useLLMLogStore } from "@/stores/llmLogStore";
import LLMLogsView from "@/components/llmlogs/LLMLogsView";

const LLMLogsMainPage: React.FC = () => {
  const context = useContext(NativeAgentsContext);
  const nativeAgentsService = context?.connector;
  const isConnected = context?.isConnected;

  const { setConnection, setAgentId, loadLogs, loadStats } = useLLMLogStore();

  // Setup connection
  useEffect(() => {
    if (nativeAgentsService) {
      setConnection(nativeAgentsService);
      setAgentId(nativeAgentsService.getAgentId ? nativeAgentsService.getAgentId() : null);
    }
  }, [nativeAgentsService, setConnection, setAgentId]);

  // Load logs when connected
  useEffect(() => {
    if (nativeAgentsService && isConnected) {
      console.log("LLMLogsMainPage: Connection ready, loading logs");
      loadLogs();
      loadStats();
    }
  }, [nativeAgentsService, isConnected, loadLogs, loadStats]);

  return (
    <div className="h-full dark:bg-gray-800">
      <Routes>
        <Route index element={<LLMLogsView />} />
      </Routes>
    </div>
  );
};

export default LLMLogsMainPage;

