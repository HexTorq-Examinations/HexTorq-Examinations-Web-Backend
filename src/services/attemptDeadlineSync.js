// Calculates the schedule cap for legacy attempts that do not yet have their
// own persisted deadline. New attempts persist an immutable `expiresAt`.
const mappingDeadline = (mapping, profile) => new Date(
  mapping.endAt.getTime() + (mapping.graceMinutes + Math.max(0, profile?.extraTimeMinutes || 0)) * 60 * 1000
);

module.exports = { mappingDeadline };
