import { useEffect, useRef, useState } from "react";

const CHOICE_KEY = "dejaml.notifyWhenDone";

/** The label of a study that ended without naming a verdict. */
export const FINISHED = "Finished";

export type FinishAlert = { state: "on" | "off" | "blocked" | "unsupported"; toggle: () => void };

function remembered(): boolean {
  try {
    return window.localStorage.getItem(CHOICE_KEY) === "1";
  } catch {
    return false;
  }
}

const permission = (): NotificationPermission | null => ("Notification" in window ? Notification.permission : null);

/**
 * Tells someone who looked away that their study ended: always in the tab's
 * title, and as a browser notification when they asked for one. Only a study
 * this page saw running counts, so reopening an old one stays quiet. `result`
 * is null until the study ends; no measured or reported value is ever included.
 */
export function useFinishAlert({
  title,
  result,
  started,
  enabled,
}: {
  title: string;
  result: string | null;
  /** The study's events have begun to arrive; until then nothing says whether it is still going. */
  started: boolean;
  enabled: boolean;
}): FinishAlert {
  const [wanted, setWanted] = useState(remembered);
  const [allowed, setAllowed] = useState(permission);
  const sawRunning = useRef(false);
  const originalTitle = useRef(document.title);

  useEffect(() => {
    const original = originalTitle.current;
    return () => {
      document.title = original;
    };
  }, []);

  useEffect(() => {
    if (enabled) document.title = `${result ?? "Running"} · ${title} · DéjàML`;
  }, [enabled, result, title]);

  useEffect(() => {
    if (!enabled || !started) return;
    if (result === null) {
      // A finished study replays its saved events in one burst; one that is still going outlasts that.
      const timer = setTimeout(() => (sawRunning.current = true), 1_500);
      return () => clearTimeout(timer);
    }
    if (!sawRunning.current) return;
    sawRunning.current = false;
    if (!wanted || permission() !== "granted" || document.hasFocus()) return;
    try {
      const note = new Notification(result === FINISHED ? "Study finished" : `Study finished: ${result}`, {
        body: title,
        tag: "dejaml-study",
      });
      note.onclick = () => {
        window.focus();
        note.close();
      };
    } catch {
      // Some mobile browsers allow notifications only from a service worker; the tab's title still says it.
    }
  }, [enabled, started, result]);

  const choose = (next: boolean) => {
    setWanted(next);
    try {
      window.localStorage.setItem(CHOICE_KEY, next ? "1" : "0");
    } catch {
      // Without storage the choice lasts for this page.
    }
  };

  const toggle = async () => {
    if (wanted && allowed === "granted") return choose(false);
    const answer = await Notification.requestPermission();
    setAllowed(answer);
    if (answer === "granted") choose(true);
  };

  return {
    state: allowed === null ? "unsupported" : allowed === "denied" ? "blocked" : wanted && allowed === "granted" ? "on" : "off",
    toggle: () => void toggle(),
  };
}
