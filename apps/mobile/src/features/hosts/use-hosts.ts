import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import type { HostRow } from "../account/account-view-model";
import { HostConnections, type HostLinkFactory, type HostSessions } from "./connections";
import { type HomeModel, homeModel } from "./home-model";
import type { ReaderLink } from "./relay-link";

export type HostsController = {
  readonly hosts: readonly HostSessions[];
  readonly model: HomeModel;
  refresh(): Promise<void>;
  link(deviceId: string): ReaderLink | null;
};

type Registry = { create: HostLinkFactory<ReaderLink>; connections: HostConnections<ReaderLink> };

export function useHosts(rows: readonly HostRow[], create: HostLinkFactory<ReaderLink>): HostsController {
  const [, bump] = useState(0);
  const [registry, setRegistry] = useState<Registry | null>(null);
  // A new account or a disabled switch must hide the previous sessions immediately.
  const connections = registry?.create === create ? registry.connections : null;

  // §5: the rows an explicit check works on, even when nothing re-rendered.
  const latest = useRef(rows);
  useEffect(() => { latest.current = rows; }, [rows]);

  useEffect(() => {
    const next = new HostConnections({ create, onChange: () => bump((count) => count + 1) });
    setRegistry({ create, connections: next });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void next.refresh();
    });
    return () => {
      subscription.remove();
      void next.dispose();
    };
  }, [create]);

  const fingerprint = JSON.stringify(rows);
  useEffect(() => {
    if (!connections) return;
    let cancelled = false;
    void connections.sync(rows).then(() => {
      if (!cancelled) return connections.refresh();
    });
    return () => {
      cancelled = true;
    };
    // Account snapshots can repeat the same list with fresh object identities.
  }, [connections, fingerprint]);

  const hosts = connections?.view().filter(({ target }) => rows.some((row) =>
    row.deviceId === target.deviceId && row.hostId === target.hostId && row.online === target.online,
  )) ?? [];
  return {
    hosts,
    model: homeModel(hosts),
    refresh: useCallback(async () => {
      if (!connections) return;
      // §5: a grant can authorize a Host whose row never changed, so an
      // explicit check re-aligns the links with the account's current Host
      // list before it reconnects and re-reads every session list. It opens no
      // session and changes no sharing switch.
      await connections.sync(latest.current);
      await connections.refresh();
    }, [connections]),
    link: useCallback((deviceId: string) => connections?.link(deviceId) ?? null, [connections]),
  };
}
