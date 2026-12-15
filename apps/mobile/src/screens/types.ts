import type { Translate } from "../app/i18n";
import type { Theme } from "../app/theme";

/** What every screen gets: the locale's translator and the resolved theme (§7.2). */
export type ScreenProps = {
  readonly t: Translate;
  readonly theme: Theme;
};
