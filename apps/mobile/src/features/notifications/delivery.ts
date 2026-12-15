import type { Translate } from "../../app/i18n";
import type { NotificationPort } from "../../platform/notifications";
import type { NotificationDelivery } from "./center";
import type { NotificationCopy } from "./model";

/*
 * Resolving copy and handing notices to the platform port (android app design
 * §6.4: “the notification copy is built on the phone from the decrypted event
 * — the relay never sees it”, §7.2: every visible string goes through i18n).
 */

/** Resolve one keyed copy into the strings Android shows. */
export function resolveCopy(t: Translate, copy: NotificationCopy): { title: string; body: string } {
  return {
    title: t(copy.titleKey, copy.titleVars),
    body: t(copy.bodyKey, copy.bodyVars),
  };
}

/**
 * The `NotificationCenter` delivery, backed by the platform port. The port
 * degrades to a no-op when the native module is missing, so a test or a
 * Metro-only session never throws from here.
 */
export function portDelivery(port: NotificationPort, t: Translate): NotificationDelivery {
  return {
    post(notice) {
      const text = resolveCopy(t, notice.copy);
      void port.post({
        id: notice.id,
        channel: notice.channel,
        title: text.title,
        body: text.body,
        alert: notice.alert,
      });
    },
    cancel(id) {
      void port.cancel(id);
    },
  };
}
