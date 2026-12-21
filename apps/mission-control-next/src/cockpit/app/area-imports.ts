// Vite emits each destination's preload dependencies alongside these imports. Keep them off Chat's initial path.
export const loadSettingsArea = async () => ({
  default: (await import("../areas/settings/SettingsArea")).SettingsArea,
});
export const loadInboxArea = async () => ({ default: (await import("../areas/inbox/InboxArea")).InboxArea });
export const loadWorkArea = async () => ({ default: (await import("../areas/work/WorkArea")).WorkArea });
export const loadCapabilitiesArea = async () => ({
  default: (await import("../areas/capabilities/CapabilitiesArea")).CapabilitiesArea,
});
export const loadLibraryArea = async () => ({
  default: (await import("../areas/library/LibraryArea")).LibraryArea,
});
export const loadSystemArea = async () => ({
  default: (await import("../areas/system/SystemArea")).SystemArea,
});
export const loadGallery = async () => ({ default: (await import("./Gallery")).Gallery });
export const loadScriptsArea = async () => ({
  default: (await import("../areas/scripts/ScriptsArea")).ScriptsArea,
});

export const loadChatProjects = async () => ({
  default: (await import("../areas/chat/ChatProjects")).ChatProjects,
});
