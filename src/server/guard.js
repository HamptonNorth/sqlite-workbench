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

import { isIP } from "node:net";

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

  if (req.method === "POST" || req.method === "PUT") {
    const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return { status: 415, error: "Send application/json." };
  }
  return null;
}
