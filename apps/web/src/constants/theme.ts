import type { Theme } from "@/lib/theme-preference";

export interface I_THEME_OPTION {
  key: Theme;
  value: Theme;
  /** English fallback label; UI copy comes from `settings.theme.*` via i18n. */
  label: string;
  type: "light" | "dark";
  icon: {
    color1: string;
    color2: string;
    border: string;
  };
}

/**
 * Every selectable theme, in picker order (mirrors the Kagaz theme menu).
 * The `icon` swatches are the palette's background/primary pair so the
 * Settings picker shows a two-tone preview dot per option.
 */
export const THEME_OPTIONS: I_THEME_OPTION[] = [
  {
    key: "system",
    value: "system",
    label: "System preference",
    type: "light",
    icon: {
      border: "#DEE2E6",
      color1: "#FAFAFA",
      color2: "#3E77FD",
    },
  },
  {
    key: "light",
    value: "light",
    label: "Light",
    type: "light",
    icon: {
      border: "#DEE2E6",
      color1: "#FFFFFF",
      color2: "#171717",
    },
  },
  {
    key: "paper",
    value: "paper",
    label: "Paper",
    type: "light",
    icon: {
      border: "#c5c1b3",
      color1: "#fbfaf6",
      color2: "#162235",
    },
  },
  {
    key: "sepia",
    value: "sepia",
    label: "Sepia",
    type: "light",
    icon: {
      border: "#bea382",
      color1: "#f3ebd7",
      color2: "#683b18",
    },
  },
  {
    key: "forest",
    value: "forest",
    label: "Forest",
    type: "light",
    icon: {
      border: "#9fb59f",
      color1: "#ebf8eb",
      color2: "#154f2f",
    },
  },
  {
    key: "rose",
    value: "rose",
    label: "Rose",
    type: "light",
    icon: {
      border: "#d3b4c1",
      color1: "#fff3f8",
      color2: "#7a2b56",
    },
  },
  {
    key: "contrast",
    value: "contrast",
    label: "High contrast (light)",
    type: "light",
    icon: {
      border: "#1b1b1b",
      color1: "#ffffff",
      color2: "#060606",
    },
  },
  {
    key: "contrast-dark",
    value: "contrast-dark",
    label: "High contrast (dark)",
    type: "dark",
    icon: {
      border: "#dedede",
      color1: "#000000",
      color2: "#f5f5f5",
    },
  },
  {
    key: "dark",
    value: "dark",
    label: "Dark",
    type: "dark",
    icon: {
      border: "#2E3234",
      color1: "#0a0a0a",
      color2: "#e5e5e5",
    },
  },
  {
    key: "grey",
    value: "grey",
    label: "Grey",
    type: "dark",
    icon: {
      border: "#484d58",
      color1: "#1a1d23",
      color2: "#e8ebf2",
    },
  },
  {
    key: "midnight",
    value: "midnight",
    label: "Midnight",
    type: "dark",
    icon: {
      border: "#384768",
      color1: "#060c1d",
      color2: "#94b6ff",
    },
  },
];
