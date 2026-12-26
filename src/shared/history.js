// One line of query history, worked out the same way whoever keeps it: the
// browser tab (the default) or the sidecar (--history).

/**
 * @param {string} sql
 * @param {object} body     the /run response
 * @param {number} started  Date.now() when it was sent
 */
export function historyEntry(sql, body, started) {
  const failed = body.error !== undefined;
  return {
    sql,
    at: new Date(started).toISOString(),
    kind: failed ? (body.code === "cancelled" ? "cancelled" : "error")
      : body.mode === "read" ? "read"
      : body.committed ? "commit" : "preview",
    ms: body.ms ?? Date.now() - started,
    rows: failed ? null : (body.mode === "read" ? body.rowCount : body.rowsAffected) ?? null,
    error: failed ? body.error : null,
  };
}
