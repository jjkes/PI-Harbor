import type { RacpSession } from "@pi-harbor/shared";
import type { Translate } from "../app/i18n";
import type { Theme } from "../app/theme";
import type { HostSessions } from "../features/hosts/connections";

/** What every screen gets: the locale's translator and the resolved theme (§7.2). */
export type ScreenProps = {
  readonly t: Translate;
  readonly theme: Theme;
};

export type SessionTreeProps = ScreenProps & {
  readonly host: HostSessions;
  readonly managementAvailable: boolean;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNewSession?: (projectId: string, workspaceId?: string) => void;
  readonly onNewWorkspace?: (projectId: string) => void;
  readonly onArchiveSession?: (session: RacpSession) => void;
};
