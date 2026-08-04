const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const logger = require('../lib/logger');

// Student code runs inside a locked-down, throwaway Docker container — this
// VPS also hosts other production services (including a payments backend),
// so nothing here may touch the network, the host filesystem, or run
// unbounded. Every limit below exists to contain a hostile or broken program.
const JAVA_IMAGE = process.env.CODE_EXEC_JAVA_IMAGE || 'eclipse-temurin:21-jdk-alpine';
const RUN_TIMEOUT_SECONDS = 10;
const HARD_KILL_MS = (RUN_TIMEOUT_SECONDS + 15) * 1000; // headroom for compiling + N sequential runs
const MAX_OUTPUT_CHARS = 20000;
const MAX_STDIN_CHARS = 20000;
const MAX_CODE_CHARS = 100000;
const MAX_BATCH_TEST_CASES = 20;

const truncate = (text) => (text.length > MAX_OUTPUT_CHARS
  ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [output truncated]`
  : text);

const runDocker = (args, { timeoutMs = HARD_KILL_MS } = {}) => new Promise((resolve) => {
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;

  const killer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);

  child.stdout.on('data', (chunk) => { if (stdout.length < MAX_OUTPUT_CHARS * 2) stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString('utf8'); });

  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(killer);
    resolve({ stdout: '', stderr: `Execution failed to start: ${err.message}`, timedOut: false, exitCode: null });
  });

  child.on('close', (exitCode) => {
    if (settled) return;
    settled = true;
    clearTimeout(killer);
    resolve({ stdout, stderr: truncate(stderr), timedOut, exitCode });
  });
});

// Splits the combined marker-delimited container output back into structured
// results. The marker is random per run so a student's own program output
// can't be crafted to forge a delimiter and spoof a passing result.
const parseBatchOutput = (raw, marker, testCaseCount) => {
  const lines = raw.split('\n');
  let i = 0;
  const readUntil = (endTag) => {
    const collected = [];
    while (i < lines.length && lines[i] !== `@@@${marker}:${endTag}@@@`) {
      collected.push(lines[i]);
      i += 1;
    }
    i += 1; // skip the end marker itself
    return truncate(collected.join('\n'));
  };

  let compileStatus = null;
  let compileOutput = '';
  const testResults = [];

  while (i < lines.length) {
    const line = lines[i];
    const compileStatusMatch = line.match(new RegExp(`^@@@${marker}:COMPILE_STATUS:(-?\\d+)@@@$`));
    const tcStartMatch = line.match(new RegExp(`^@@@${marker}:TC_START:(\\d+)@@@$`));

    if (compileStatusMatch) {
      compileStatus = Number(compileStatusMatch[1]);
      i += 1;
      compileOutput = readUntil('COMPILE_END');
      if (compileStatus !== 0) break;
    } else if (tcStartMatch) {
      i += 1;
      const statusLine = lines[i] || '';
      const statusMatch = statusLine.match(new RegExp(`^@@@${marker}:TC_STATUS:(-?\\d+)@@@$`));
      const status = statusMatch ? Number(statusMatch[1]) : null;
      i += 1;
      const stdout = readUntil('TC_STDOUT_END');
      const stderr = readUntil('TC_STDERR_END');
      testResults.push({ stdout, stderr, timedOut: status === 124 });
    } else {
      i += 1;
    }
  }

  // Defensive: if the container was killed mid-run, pad missing test results
  // as failures rather than silently under-counting.
  while (testResults.length < testCaseCount && compileStatus === 0) {
    testResults.push({ stdout: '', stderr: 'No output captured (execution interrupted).', timedOut: false });
  }

  return { compileStatus, compileOutput, testResults };
};

const buildBatchScript = (marker, testCaseCount) => {
  const lines = [
    'cd /tmp',
    'cp /workspace/Main.java Main.java',
    `COMPILE_OUT=$(javac Main.java 2>&1); COMPILE_STATUS=$?`,
    `echo "@@@${marker}:COMPILE_STATUS:$COMPILE_STATUS@@@"`,
    'echo "$COMPILE_OUT"',
    `echo "@@@${marker}:COMPILE_END@@@"`,
    'if [ $COMPILE_STATUS -ne 0 ]; then exit 0; fi',
  ];
  for (let idx = 0; idx < testCaseCount; idx += 1) {
    lines.push(
      `echo "@@@${marker}:TC_START:${idx}@@@"`,
      `timeout ${RUN_TIMEOUT_SECONDS} java -Xmx200m Main < /workspace/tc_${idx}.in > out.txt 2> err.txt`,
      `echo "@@@${marker}:TC_STATUS:$?@@@"`,
      'cat out.txt',
      `echo "@@@${marker}:TC_STDOUT_END@@@"`,
      'cat err.txt',
      `echo "@@@${marker}:TC_STDERR_END@@@"`,
    );
  }
  return lines.join('\n');
};

// Compiles the given Java source once inside a single sandboxed container,
// then — only if compilation succeeded — runs it against every test case
// input, all within that same container. Avoids spinning up one Docker
// container per test case.
const runJavaBatch = async ({ code, testCases = [] }) => {
  if (typeof code !== 'string' || !code.trim()) {
    return { compileError: 'No code submitted.', testResults: [] };
  }
  if (code.length > MAX_CODE_CHARS) {
    return { compileError: 'Submitted code is too large.', testResults: [] };
  }
  const boundedTestCases = testCases.slice(0, MAX_BATCH_TEST_CASES);

  const runDir = path.join(os.tmpdir(), `hextorq-run-${crypto.randomUUID()}`);
  await fs.mkdir(runDir, { recursive: true });
  const marker = crypto.randomUUID();

  try {
    await fs.writeFile(path.join(runDir, 'Main.java'), code, 'utf8');
    await Promise.all(boundedTestCases.map((tc, idx) => fs.writeFile(
      path.join(runDir, `tc_${idx}.in`),
      String(tc.input ?? '').slice(0, MAX_STDIN_CHARS),
      'utf8',
    )));

    const script = buildBatchScript(marker, boundedTestCases.length);
    const dockerArgs = [
      'run', '--rm',
      '--network', 'none',
      '--memory', '256m',
      '--memory-swap', '256m',
      '--cpus', '1',
      '--pids-limit', '64',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--read-only',
      '--tmpfs', '/tmp:rw,exec,size=64m',
      '-v', `${runDir}:/workspace:ro`,
      '--user', '1000:1000',
      JAVA_IMAGE,
      'sh', '-c', script,
    ];

    const raw = await runDocker(dockerArgs);
    const parsed = parseBatchOutput(raw.stdout, marker, boundedTestCases.length);

    if (parsed.compileStatus !== 0) {
      return { compileError: truncate(parsed.compileOutput) || raw.stderr || 'Compilation failed.', testResults: [] };
    }
    return {
      compileError: null,
      testResults: parsed.testResults.map((r) => ({
        actualOutput: r.stdout,
        stderr: r.stderr,
        timedOut: r.timedOut,
      })),
    };
  } catch (err) {
    logger.error({ err }, 'code execution failed');
    return { compileError: null, testResults: [], executionFailed: true };
  } finally {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
  }
};

module.exports = { runJavaBatch };
