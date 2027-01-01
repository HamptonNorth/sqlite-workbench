// Who may talk to the server. Binding to 127.0.0.1 keeps other MACHINES out, but
// not other WEBSITES: any page open in the same browser can send requests to
// localhost. Two attacks, two checks:
//
//   * Cross-site request: evil.example POSTs to http://127.0.0.1:9999/api/run.
//     The browser labels it with an Origin that isn't ours - refuse it. Bodies
//     must also be declared as JSON, which a plain cross-site form can't do.
//   * DNS rebinding: evil.example re-points its own name at 127.0.0.1, so the
//     browser thinks it IS same-origin. The Host header still says evil.example,
//     so only accept hosts we expect. An IP address is always fine: rebinding
//     needs a name.

//
// A third caller gets past both: another ACCOUNT on the same computer, which can
// open 127.0.0.1 as easily as we can. On a shared server that matters, so there
// the API also wants a secret made up for this run (--token). See withoutToken().

import { isIP } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

function hostnameOf(hostHeader) {
  try { return new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { return null; }
}

/** @returns null if the request is acceptable, else { status, error } */
export function refuse(req, { allowHosts = [] } = {}) {
  const hostHeader = req.headers.get("host");
  const name = hostHeader ? hostnameOf(hostHeader) : null;
  const known =
    name &&
    (name === "localhost" ||
      isIP(name.replace(/^\[|\]$/g, "")) !== 0 ||
      allowHosts.some((h) => h.toLowerCase() === name));
  if (!known) {
    return {
      status: 403,
      error: `Refused: unexpected host "${hostHeader ?? ""}". If this is how you reach the workbench, start it with --allow-host ${name ?? "<name>"}.`,
    };
  }

  const origin = req.headers.get("origin");
  if (origin !== null) {
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { /* "null" or malformed */ }
    if (originHost !== hostHeader.toLowerCase()) {
      return { status: 403, error: "Refused: request came from another website." };
    }
  }

  return notJson(req);
}

function notJson(req) {
  if (req.method !== "POST" && req.method !== "PUT") return null;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return type === "application/json" ? null : { status: 415, error: "Send application/json." };
}

/** The same for a workbench inside another app, which is often behind a proxy that
 *  changes Host. So ask the browser itself, which says where a request came from,
 *  though only over https or on localhost. Without that a cross-site form still
 *  can't send JSON.
 *  @returns null if the request is acceptable, else { status, error } */
export function refuseCrossSite(req) {
  const from = req.headers.get("sec-fetch-site");
  if (from && from !== "same-origin" && from !== "none") {
    return { status: 403, error: "Refused: request came from another website." };
  }
  return notJson(req);
}

/** The header that carries the secret. Not a cookie: the browser shares those between
 *  every port of 127.0.0.1, so two workbenches would swap theirs, and other local
 *  servers would be sent them. */
export const TOKEN_HEADER = "x-workbench-token";

export const newToken = () => randomBytes(32).toString("base64url");

const digest = (s) => createHash("sha256").update(s).digest();

/** @returns null if the request carries the secret, or none is needed; else { status, error, code } */
export function withoutToken(req, token) {
  if (!token) return null;
  // Hashed first, because timingSafeEqual needs equal lengths.
  if (timingSafeEqual(digest(req.headers.get(TOKEN_HEADER) ?? ""), digest(token))) return null;
  return {
    status: 401,
    code: "token",
    error: "This workbench is protected. Open the full address it printed when it started, including the part after #.",
  };
}
