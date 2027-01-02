import {
  Cloud,
  Database,
  Info,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";

export type SettingTab = "preferences" | "data" | "sync" | "about";

export type SettingNavItem = {
  key: SettingTab;
  icon: LucideIcon;
  labelKey: "tabs.preferences" | "tabs.data" | "tabs.sync" | "tabs.about";
};

export const SETTING_NAV_ITEMS: SettingNavItem[] = [
  {
    key: "preferences",
    icon: SlidersHorizontal,
    labelKey: "tabs.preferences",
  },
  {
    key: "data",
    icon: Database,
    labelKey: "tabs.data",
  },
  {
    key: "sync",
    icon: Cloud,
    labelKey: "tabs.sync",
  },
  {
    key: "about",
    icon: Info,
    labelKey: "tabs.about",
  },
];
