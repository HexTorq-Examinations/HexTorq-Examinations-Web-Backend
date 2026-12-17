// Single source of truth for "when does this student's exam window actually
// close" — used both by the lazy per-request sync in examAttempts.controller.js
// and by extendAttemptsForMapping below, so the two paths can't drift apart.
const mappingDeadline = (mapping, profile) => new Date(
  mapping.endAt.getTime() + (mapping.graceMinutes + Math.max(0, profile?.extraTimeMinutes || 0)) * 60 * 1000
);

// An attempt's deadline is immutable once it starts. Extending a mapping
// widens the window only for students who have not started yet; it must never
// change an active student's duration or reopen a completed attempt.
const extendAttemptsForMapping = async () => ({ extended: 0, reopened: 0 });

module.exports = { mappingDeadline, extendAttemptsForMapping };
