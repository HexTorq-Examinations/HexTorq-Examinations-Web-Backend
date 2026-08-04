require('dotenv').config();
const prisma = require('./lib/prisma');
const { startCodingEvalWorker } = require('./workers/codingEvalWorker');

const worker = startCodingEvalWorker({
  pollIntervalMs: Number(process.env.CODING_EVAL_POLL_INTERVAL_MS) || 5000,
  batchSize: Number(process.env.CODING_EVAL_BATCH_SIZE) || 10,
});

console.log(`Coding evaluation worker started: ${worker.workerId}`);

const shutdown = async () => {
  worker.stop();
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
