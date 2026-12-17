// Calculates the schedule cap for legacy attempts that do not yet have their
// own persisted deadline. New attempts persist an immutable `expiresAt`.
const mappingDeadline = (mapping, profile) => new Date(
  mapping.endAt.getTime() + (mapping.graceMinutes + Math.max(0, profile?.extraTimeMinutes || 0)) * 60 * 1000
);

// An attempt's deadline is immutable once it starts. Extending a mapping
// widens the window only for students who have not started yet; it must never
// change an active student's duration or reopen a completed attempt.
const extendAttemptsForMapping = async () => ({ extended: 0, reopened: 0 });

module.exports = { mappingDeadline, extendAttemptsForMapping };
