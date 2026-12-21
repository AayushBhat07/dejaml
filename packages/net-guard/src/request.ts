import { NetGuardError } from "./errors.js";
import { parseIpLiteral } from "./ip.js";

/** What the two guarded clients (`safeDownload`, `createGuardedFetch`) share. */

export function sameAddress(left: string | undefined, right: string): boolean {
  if (left === undefined) return false;
  const a = parseIpLiteral(left);
  const b = parseIpLiteral(right);
  return a !== null && b !== null && a.family === b.family && Buffer.compare(a.bytes, b.bytes) === 0;
}

const TLS_ERROR_CODES = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_OSSL_)/;

export function toNetGuardError(error: unknown, signal: AbortSignal): NetGuardError {
  if (signal.aborted && signal.reason instanceof NetGuardError) {
    return signal.reason;
  }
  if (error instanceof NetGuardError) {
    return error;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (code === "EEXIST") {
    return new NetGuardError("destination_exists", "Destination or partial file already exists", { cause: error });
  }
  if (TLS_ERROR_CODES.test(code)) {
    return new NetGuardError("tls_failed", `TLS verification failed (${code})`, { cause: error });
  }
  return new NetGuardError("request_failed", `Request failed${code ? ` (${code})` : ""}`, { cause: error });
}

export function parseContentLength(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^\d{1,16}$/.test(value.trim())) throw new NetGuardError("request_failed", "Response has a malformed content-length");
  return Number(value.trim());
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
