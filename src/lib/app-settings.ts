const asRecord = (value: unknown): Record<string, unknown> => (
  !!value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
);

/**
 * 只更新 settings.json 的 general 段，保留磁盘上的其它设置。
 * 开关和设置页可能先后写同一份文件，统一走这里可以避免互相覆盖。
 */
export const saveGeneralSettingsPatch = async (
  patch: Record<string, unknown>,
): Promise<void> => {
  const data = await window.electronAPI.loadData("settings").catch(() => null);
  const settings = asRecord(data);
  const general = asRecord(settings.general);
  const result = await window.electronAPI.saveData("settings", {
    ...settings,
    general: { ...general, ...patch },
  });
  if (!result?.success) throw new Error(result?.error || "SETTINGS_SAVE_FAILED");
};
