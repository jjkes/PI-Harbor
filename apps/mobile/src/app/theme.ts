import { Appearance } from "react-native";

export type ThemeMode = "dark" | "light";

// Keep the graphite brand accent. Signal colors always accompany text or an icon.
const LIGHT = {
  background: "#fafafa",
  surface: "#ffffff",
  surfaceRaised: "#eff0f2",
  border: "#e1e3e6",
  textPrimary: "#191b1e",
  textSecondary: "#484d55",
  textMuted: "#636870",
  accent: "#1a1c1f",
  accentText: "#ffffff",
  success: "#117447",
  successSurface: "#def5e8",
  warning: "#984305",
  warningSurface: "#fff0de",
  danger: "#b52432",
  dangerSurface: "#ffebed",
};

type Palette = Readonly<typeof LIGHT>;
const DARK: Palette = {
  background: "#161718",
  surface: "#212224",
  surfaceRaised: "#2c2e31",
  border: "#383b3f",
  textPrimary: "#f5f5f6",
  textSecondary: "#c1c4c8",
  textMuted: "#a4a8ae",
  accent: "#f5f5f6",
  accentText: "#18191b",
  success: "#65dc98",
  successSurface: "#18392b",
  warning: "#ffaf69",
  warningSurface: "#422c1d",
  danger: "#ff939c",
  dangerSurface: "#442327",
};

export const typography = {
  title: { fontSize: 28, lineHeight: 36, fontWeight: "700" },
  subtitle: { fontSize: 17, lineHeight: 24, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 24, fontWeight: "400" },
  label: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  caption: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
} as const;

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, touchTarget: 48 } as const;
export const radii = { sm: 8, md: 12, lg: 16 } as const;

export function paletteFor(mode: ThemeMode): Palette {
  return mode === "light" ? LIGHT : DARK;
}

export function systemThemeMode(): ThemeMode {
  return Appearance.getColorScheme() === "light" ? "light" : "dark";
}

export type Theme = { readonly mode: ThemeMode; readonly palette: Palette };

export function themeFor(mode: ThemeMode = systemThemeMode()): Theme {
  return { mode, palette: paletteFor(mode) };
}
