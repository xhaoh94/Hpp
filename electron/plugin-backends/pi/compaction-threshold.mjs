/**
 * 把 Hpp 的压缩阈值（百分比）换算成 Pi SDK 的 reserveTokens。
 *
 * Pi 的自动压缩判定是 `contextTokens > contextWindow - reserveTokens`，
 * 即「离窗口上限还剩多少 token」，和 Hpp 的百分比不是同一套口径。
 * 百分比必须按当前模型窗口现算：写死一个绝对值，切换到不同窗口的模型后
 * 触发点会整体漂移（窗口越大越接近满，1M 窗口下 16K 只相当于 98.4%）。
 *
 * 100% 表示不按阈值自动压缩：reserveTokens = 0 时只有估算真的超过窗口才会
 * 触发，Pi 自身的溢出恢复（overflow recovery）仍会介入，不会让会话直接报错。
 */
export const resolvePiCompactionReserveTokens = (contextWindow, percent) => {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
  if (!Number.isFinite(percent)) return null;
  const clamped = Math.min(100, Math.max(0, percent));
  // Pi 的 schema 只接受非负安全整数；上限压在 window - 1，避免 reserve 等于
  // 窗口后 `contextTokens > 0` 恒真、每条消息都触发压缩。
  const reserveTokens = Math.round(contextWindow * (1 - clamped / 100));
  return Math.max(0, Math.min(contextWindow - 1, reserveTokens));
};

// 旧版也有 getCompactionSettings，但不接受模型。用隔离的内存设置验证
// SDK 确实按模型读取，避免误判后关闭 Hpp 的回合结束兜底。
const supportsModelCompaction = (SettingsManager) => {
  try {
    const probe = SettingsManager.inMemory({
      compaction: { reserveTokens: 10, modelOverrides: { "hpp/probe": { reserveTokens: 20 } } },
    });
    return probe.getCompactionSettings({ provider: "hpp", id: "probe" }).reserveTokens === 20
      && probe.getCompactionSettings().reserveTokens === 10;
  } catch {
    return false;
  }
};

/** 只覆盖当前会话的读取结果，保留 Pi 的全局、项目和其它模型配置。 */
export function createPiCompactionSettings(settingsManager, SettingsManager) {
  if (!supportsModelCompaction(SettingsManager) || settingsManager.getCompactionEnabled?.() === false) {
    return null;
  }
  let current = null;
  const matches = (model) => current && model?.provider === current.provider && model.id === current.id;
  return {
    settingsManager: new Proxy(settingsManager, {
      get(target, property, receiver) {
        if (property !== "getCompactionSettings") return Reflect.get(target, property, receiver);
        return (model) => {
          const settings = target.getCompactionSettings(model);
          if (!matches(model)) return settings;
          const reserveTokens = resolvePiCompactionReserveTokens(model.contextWindow, current.percent);
          return reserveTokens === null ? settings : { ...settings, reserveTokens };
        };
      },
    }),
    setThreshold(model, percent) {
      current = model?.provider && model.id && Number.isFinite(percent)
        ? { provider: model.provider, id: model.id, percent }
        : null;
    },
    onModelChanged(model) {
      if (!matches(model)) current = null;
    },
  };
}
