import { PrepError } from "./errors.js";

/** The unprivileged uid:gid preparation containers run as when the host service runs as root (`nobody`). */
export const PREP_USER = "65534:65534";
const NOBODY_ID = 65534;
const MAX_ID = 2 ** 31 - 2;

/**
 * The identity preparation containers run as. The policy (see README "Container identity"):
 *
 * - service runs as root (Linux servers, CI): `65534:65534` (`nobody`), and only the two writable
 *   mounts are chowned to it; nothing else on the host becomes writable;
 * - service runs as a non-root user (macOS Docker Desktop, rootless or desktop Linux): that
 *   user's own `uid:gid` (for example `501:20` on macOS), so the writable mounts stay owner-only
 *   (never world-writable) and the service can measure and remove every file the container wrote;
 * - no POSIX ids (Windows): `65534:65534`, and the writable mounts are made 0777 because Docker
 *   Desktop on Windows does not map host ownership.
 *
 * The container is never root: a non-root service whose uid or gid is 0 (the root group), or not
 * a plain integer id, is refused with `invalid_policy` instead of being passed to `docker --user`.
 */
export type PrepContainerIdentity = {
  /** The `--user` value, `uid:gid`. */
  user: string;
  uid: number;
  gid: number;
  source: "nobody_as_root" | "service_user" | "nobody_without_posix_ids";
};

/** Selects and validates the container identity for the given host process ids (defaults to this process). */
export function selectPrepIdentity(
  host: { uid: number | undefined; gid: number | undefined } = { uid: process.getuid?.(), gid: process.getgid?.() },
): PrepContainerIdentity {
  const { uid, gid } = host;
  if (uid === undefined || gid === undefined) {
    return { user: PREP_USER, uid: NOBODY_ID, gid: NOBODY_ID, source: "nobody_without_posix_ids" };
  }
  if (uid === 0) return { user: PREP_USER, uid: NOBODY_ID, gid: NOBODY_ID, source: "nobody_as_root" };
  for (const [what, id] of [
    ["uid", uid],
    ["gid", gid],
  ] as const) {
    if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ID) {
      throw new PrepError("invalid_policy", `preparation containers must run as a non-root ${what}; the service ${what} is ${String(id)}`);
    }
  }
  return { user: `${uid}:${gid}`, uid, gid, source: "service_user" };
}
