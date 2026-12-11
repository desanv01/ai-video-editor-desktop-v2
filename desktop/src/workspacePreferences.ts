import type { AppSettings } from "./types/api";

const settingsKey = "ai-video-editor.settings";
const toursKey = "aivora.dismissed-tours";

export function defaultAppSettings(): AppSettings {
  return {
    backend_url: "http://localhost:8000",
    asr_provider: "voxtral",
    domain_terms: [],
    auto_accept_threshold: 0.85,
    export_folder: null,
    appearance_theme: "dark",
    interface_density: "comfortable",
    guided_tours_enabled: true,
    guided_hints_enabled: true,
  };
}

export function readWorkspacePreferences(): AppSettings {
  try {
    return { ...defaultAppSettings(), ...JSON.parse(localStorage.getItem(settingsKey) ?? "{}") };
  } catch {
    return defaultAppSettings();
  }
}

export function storeWorkspacePreferences(settings: AppSettings): void {
  localStorage.setItem(settingsKey, JSON.stringify(settings));
}

export function readDismissedTours(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(toursKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function storeDismissedTours(tours: string[]): void {
  localStorage.setItem(toursKey, JSON.stringify(tours));
}
