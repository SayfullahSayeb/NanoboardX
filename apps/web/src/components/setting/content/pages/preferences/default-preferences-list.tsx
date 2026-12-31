import { useTranslation } from "react-i18next";
import { SettingsControlItem } from "../../../control-item";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { I_THEME_OPTION, THEME_OPTIONS } from "@/constants/theme";
import { parseTheme, type Theme } from "@/lib/theme-preference";
import { useThemeStore } from "@/store/theme";

export default function DefaultSettingPreferencesList() {
  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const { t } = useTranslation("settings");

  // Static keys so the i18n usage report can verify every label.
  const labels: Record<Theme, string> = {
    system: t("theme.systemPreference"),
    light: t("theme.light"),
    paper: t("theme.paper"),
    sepia: t("theme.sepia"),
    forest: t("theme.forest"),
    rose: t("theme.rose"),
    contrast: t("theme.contrast"),
    "contrast-dark": t("theme.contrastDark"),
    dark: t("theme.dark"),
    grey: t("theme.grey"),
    midnight: t("theme.midnight"),
  };

  const items: { value: Theme; label: string }[] = THEME_OPTIONS.map(
    (option) => ({ value: option.value, label: labels[option.value] }),
  );
  const selectedOption =
    THEME_OPTIONS.find((option) => option.value === theme) ??
    THEME_OPTIONS[0]!;

  return (
    <div className="flex flex-col gap-y-1">
      <SettingsControlItem
        title={t("theme.title")}
        description={t("theme.description")}
        control={
          <Select
            items={items}
            value={theme}
            onValueChange={(value) => setTheme(parseTheme(value))}
          >
            <SelectTrigger className="w-full max-w-60 rounded-sm">
              <SelectValue>
                <ThemeOptionIcon option={selectedOption} />
                {labels[theme]}
              </SelectValue>
            </SelectTrigger>
            <SelectContent
              align="end"
              alignItemWithTrigger={false}
              className="min-w-56 rounded-sm"
            >
              <SelectGroup>
                {items.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    <ThemeOptionIcon
                      option={
                        THEME_OPTIONS.find(
                          (option) => option.value === item.value,
                        )!
                      }
                    />
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        }
      />
    </div>
  );
}

function ThemeOptionIcon({ option }: { option: I_THEME_OPTION }) {
  return (
    <div
      className="relative flex h-4 w-4 rotate-45 transform items-center justify-center rounded-full border"
      style={{
        borderColor: option.icon.border,
      }}
    >
      <div
        className="h-full w-1/2 rounded-l-full"
        style={{
          background: option.icon.color1,
        }}
      />
      <div
        className="h-full w-1/2 rounded-r-full border-l"
        style={{
          borderLeftColor: option.icon.border,
          background: option.icon.color2,
        }}
      />
    </div>
  );
}
