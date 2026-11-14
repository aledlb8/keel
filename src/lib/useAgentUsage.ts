/**
 * Quota for every signed-in login, polled in the background.
 *
 * Each login carries its own numbers, the time those numbers were true, and
 * its own latest error (see `foldUsage`). A login that answered keeps its last
 * numbers through failed polls — they age on screen and read as stale once old
 * enough, rather than vanishing or passing for live. A login that fails is
 * kept with its reason. Only a login the backend no longer reports at all (no
 * sign-in, nothing to meter) goes.
 *
 * Each poll also checks for windows worth a warning (`usageAlerts`) and raises
 * one toast per window per login. The memory of what was warned about lives
 * at module level, so it lasts the whole launch whatever remounts. A paired
 * phone gets the same warning once per window, not once per launch: Rust
 * keeps what it sent on disk.
 *
 * Each poll tells the backend which logins have their CLI running right now
 * (`liveLogins`): a running CLI renews its own expired sign-in, so the backend
 * waits for it, and only renews a login nothing is running. Only the main
 * window polls — the meter lives in its status bar — so the set always comes
 * from the store that owns the panes, never a mirror of it. The same set is
 * also kept in Rust, and in a heartbeat file another Keel reads, whenever it
 * changes (`watchRunningLogins`).
 *
 * Bringing the private tunnel up or down changes which logins can answer at
 * all, so a poll that ran mid-transition gives only half the picture. A phase
 * that settles onto a new route asks the whole set again right away, instead
 * of leaving the missing logins to appear on the next interval or a manual
 * refresh.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { invoke } from "@/lib/invoke";
import { useAssistant } from "@/state/assistant";
import { activeDeck, useKeel } from "@/state/store";
import type { AgentAccount, Pane, Project } from "@/lib/types";
import {
  USAGE_POLL_MS,
  buildUsageQueries,
  foldUsage,
  liveLogins,
  profileLabel,
  usageKey,
  usageQueryKey,
  usageRouteChanged,
  type LoginUsage,
  type UsageSnapshot,
} from "@/lib/usage";
import { assistantIpc } from "@/lib/assistant";
import {
  alertMessage,
  alertNotice,
  noticeWindow,
  usageAlerts,
  type AlertMemory,
} from "@/lib/usageAlerts";
import { quietActive } from "@/lib/settings";

let alertMemory: AlertMemory = new Map();

/** Rare and worth reading: each window warns once, so it can stay a while. */
const WARNING_MS = 10_000;

function warn(logins: Iterable<LoginUsage>, accounts: AgentAccount[]): void {
  const now = Date.now();
  const { alerts, memory } = usageAlerts(alertMemory, logins, now);
  alertMemory = memory;
  // The same warnings reach a paired phone as plain notices, decided above.
  // The toast comes back each launch; Rust remembers on disk what the phone
  // was sent and sends each window once, and checks pairing, pause and the
  // setting again before sending.
  const assistant = useAssistant.getState().snapshot;
  const phone = Boolean(
    assistant?.tokenSet && assistant.owner && assistant.enabled && assistant.usageNotices,
  );
  // Quiet mode holds the toasts back but not the phone, which it never
  // covers. They still count as said, so ending quiet mode does not bring a
  // pile of old warnings with it; the meter in the status bar shows the
  // numbers either way.
  const quiet = quietActive(useKeel.getState().settings.alerts, now);
  for (const alert of alerts) {
    const login = profileLabel(alert.accountId, accounts);
    const { title, description } = alertMessage(alert, login, now);
    if (!quiet) toast.warning(title, { description, duration: WARNING_MS });
    if (phone) {
      void assistantIpc
        .usageNotice(alertNotice(alert, login, now), noticeWindow(alert))
        .catch(() => {});
    }
  }
}

/** Logins with a CLI running right now: panes, and a Telegram assistant turn. */
function runningLogins(): Set<string> {
  const { projects, exited } = useKeel.getState();
  const assistant = useAssistant.getState().snapshot;
  return liveLogins(
    projects,
    exited,
    assistant?.busy ? [{ agentId: assistant.agentId, accountId: assistant.accountId }] : [],
  );
}

/** How often the running logins are sent again unchanged, to keep the heartbeat fresh. */
const BUSY_REFRESH_MS = 60_000;

/**
 * Keep Rust told which logins this Keel is running (src-tauri/src/usage/busy.rs):
 * at once, whenever they change, and every minute. Rust then counts them as
 * running whoever asks for usage, and another Keel sharing the config folder
 * — a dev build beside the installed one — leaves them alone too.
 */
function watchRunningLogins(): () => void {
  let sent: string | null = null;
  let seen: unknown[] = [];
  const publish = (force: boolean) => {
    const logins = [...runningLogins()].sort();
    const key = logins.join("|");
    if (!force && key === sent) return;
    sent = key;
    void invoke("usage_busy", { logins }).catch(() => {
      sent = null;
    });
  };
  // Store updates are frequent; only these three can change the answer.
  const onChange = () => {
    const { projects, exited } = useKeel.getState();
    const now = [projects, exited, useAssistant.getState().snapshot];
    if (now.every((value, index) => value === seen[index])) return;
    seen = now;
    publish(false);
  };
  publish(true);
  const offKeel = useKeel.subscribe(onChange);
  const offAssistant = useAssistant.subscribe(onChange);
  const timer = setInterval(() => publish(true), BUSY_REFRESH_MS);
  return () => {
    offKeel();
    offAssistant();
    clearInterval(timer);
  };
}

function focusedPaneOf(
  projects: Project[],
  activeProjectId: string | null,
): Pane | null {
  const project = projects.find((item) => item.id === activeProjectId) ?? null;
  const deck = activeDeck(project);
  return deck?.focused ? (deck.panes[deck.focused] ?? null) : null;
}

export function useAgentUsage(): {
  /** Every login with numbers or a current failure, in catalogue order. */
  logins: LoginUsage[];
  fetching: boolean;
  accounts: AgentAccount[];
  /** `usageKey` of the login the focused terminal is using. */
  activeKey: string;
  refresh: () => void;
} {
  const agents = useKeel((state) => state.agents);
  const accounts = useKeel((state) => state.accounts);
  const projects = useKeel((state) => state.projects);
  const activeProjectId = useKeel((state) => state.activeProjectId);
  const [kept, setKept] = useState<Map<string, LoginUsage>>(() => new Map());
  const keptRef = useRef(kept);
  const [fetching, setFetching] = useState(false);
  const pullNow = useRef<() => void>(() => {});
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  const focused = useMemo(
    () => focusedPaneOf(projects, activeProjectId),
    [projects, activeProjectId],
  );
  const activeKey = usageKey(focused?.agentId ?? "", focused?.accountId);
  const vpnPhase = useKeel((state) => state.vpn.phase);

  const query = useMemo(
    () => buildUsageQueries(agents, accounts),
    [agents, accounts],
  );
  const key = usageQueryKey(query);
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => watchRunningLogins(), []);

  useEffect(() => {
    const live = new Set(
      queryRef.current.map((item) => usageKey(item.id, item.accountId)),
    );
    const update = (fresh: Parameters<typeof foldUsage>[1]) => {
      const next = foldUsage(keptRef.current, fresh, live);
      keptRef.current = next;
      setKept(next);
      return next;
    };
    // A login that is no longer asked about leaves at once.
    update(null);
    if (live.size === 0) return;

    let cancelled = false;
    let inFlight = false;
    // A poll asked for while one is already running must not be dropped — a
    // VPN that settles mid-poll needs the request to run against the new
    // route the moment the old one finishes.
    let queued = false;

    const pull = async () => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      setFetching(true);
      try {
        // Asked at the moment of the poll: a CLI started or quit since the
        // last one changes whether its login may be renewed.
        const running = runningLogins();
        const next = await invoke<UsageSnapshot | null>("usage_fetch", {
          agents: queryRef.current.map((item) => ({
            ...item,
            running: running.has(usageKey(item.id, item.accountId)),
          })),
        });
        if (cancelled) return;
        const logins = update(next?.agents ?? []);
        warn(logins.values(), accountsRef.current);
      } catch {
        // Keep what is on screen; it reads as stale by itself if this persists.
      } finally {
        inFlight = false;
        if (!cancelled) setFetching(false);
      }
      if (queued && !cancelled) {
        queued = false;
        void pull();
      }
    };

    pullNow.current = () => void pull();
    void pull();
    const interval = setInterval(() => void pull(), USAGE_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void pull();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      pullNow.current = () => {};
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key]);

  // The tunnel's phase decides whether the backend reaches each vendor
  // directly or through the private proxy. Once a transition settles, the
  // logins that could not answer before get asked again immediately.
  const lastVpnPhase = useRef(vpnPhase);
  useEffect(() => {
    const previous = lastVpnPhase.current;
    lastVpnPhase.current = vpnPhase;
    if (usageRouteChanged(previous, vpnPhase)) pullNow.current();
  }, [vpnPhase]);

  const logins = useMemo(
    () =>
      query.flatMap((item) => {
        const entry = kept.get(usageKey(item.id, item.accountId));
        return entry ? [entry] : [];
      }),
    [query, kept],
  );

  const refresh = useCallback(() => pullNow.current(), []);

  return {
    logins,
    fetching,
    accounts,
    activeKey,
    refresh,
  };
}
