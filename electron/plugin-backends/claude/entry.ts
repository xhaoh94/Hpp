import { ReviewBaselineStore } from "../../plugin-runtime/baseline-store";
import { resolvePluginDataDir } from "../../plugin-runtime/plugin-data-dir";
import { ClaudeSDKAgent, type ClaudeBackendContext } from "./backend";

export const createBackend = (
  sessionId: string,
  emit: (event: Record<string, unknown>) => void,
  context?: ClaudeBackendContext,
) => {
  const dataDir = resolvePluginDataDir(context?.dataDir);
  return new ClaudeSDKAgent(
    sessionId,
    emit,
    { ...context, dataDir },
    ReviewBaselineStore.fromDataDir(dataDir) ?? undefined,
  );
};