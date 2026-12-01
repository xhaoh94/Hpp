import { ReviewBaselineStore } from "../../plugin-runtime/baseline-store";
import { resolvePluginDataDir } from "../../plugin-runtime/plugin-data-dir";
import { PiSDKAgent } from "./backend";

type BackendContext = { dataDir?: string };

export const createBackend = (
  sessionId: string,
  emit: (event: Record<string, unknown>) => void,
  context?: BackendContext,
) => {
  const dataDir = resolvePluginDataDir(context?.dataDir);
  return new PiSDKAgent(
    sessionId,
    emit,
    ReviewBaselineStore.fromDataDir(dataDir) ?? undefined,
    dataDir,
  );
};