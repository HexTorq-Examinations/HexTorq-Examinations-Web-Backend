const os = require('os');
const crypto = require('crypto');
const { processCodingEvaluationJobs } = require('../services/codingEvaluation');
const prisma = require('../lib/prisma');
const logger = require('../lib/logger');

const createWorkerId = () => `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`;

const startCodingEvalWorker = ({ pollIntervalMs = 5000, batchSize = 10 } = {}) => {
  const workerId = createWorkerId();
  let stopped = false;
  let timer = null;

  const heartbeat = ({ jobsProcessed = 0, ...data } = {}) => prisma.workerHeartbeat.upsert({
    where: { id: workerId },
    update: {
      status: 'RUNNING', lastSeenAt: new Date(), stoppedAt: null, ...data,
      ...(jobsProcessed > 0 ? { jobsProcessed: { increment: jobsProcessed } } : {}),
    },
    create: { id: workerId, workerType: 'CODING_EVAL', hostname: os.hostname(), processId: process.pid, jobsProcessed, ...data },
  });

  const poll = async () => {
    if (stopped) return;
    try {
      await heartbeat();
      let claimed;
      let processed = 0;
      do {
        claimed = await processCodingEvaluationJobs(workerId, batchSize);
        processed += claimed;
      } while (!stopped && claimed === batchSize);
      await heartbeat(processed > 0 ? { lastJobAt: new Date(), jobsProcessed: processed, lastError: null } : {});
    } catch (error) {
      logger.error({ err: error, workerId }, 'coding eval worker poll failed');
      await heartbeat({ lastError: error instanceof Error ? error.message.slice(0, 2000) : String(error) }).catch(() => {});
    } finally {
      if (!stopped) timer = setTimeout(poll, pollIntervalMs);
    }
  };

  poll();

  return {
    workerId,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      prisma.workerHeartbeat.updateMany({ where: { id: workerId }, data: { status: 'STOPPED', stoppedAt: new Date(), lastSeenAt: new Date() } }).catch(() => {});
    },
  };
};

module.exports = { startCodingEvalWorker };
