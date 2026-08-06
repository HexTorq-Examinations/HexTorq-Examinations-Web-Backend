const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const prisma = require('../lib/prisma');
const logger = require('../lib/logger');
const ApiError = require('../utils/ApiError');
const { getResolvedSettingsForUser } = require('../utils/platformSettings');
const { assertSessionWithinTimeout } = require('../utils/runtimeSecurity');
const { buildLiveLoginsPayload, buildLiveMonitorPayload } = require('../controllers/results.controller');

const parseAllowedOrigins = () => {
  const defaultOrigins = [process.env.FRONTEND_URL, 'http://localhost:3000'].filter(Boolean).join(',');
  return (process.env.CORS_ORIGIN || defaultOrigins)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
};

const authenticateSocket = async (token) => {
  if (!token) throw new ApiError(401, 'Authentication token missing');

  const payload = jwt.verify(token, process.env.JWT_SECRET);
  if (!payload.sid) throw new ApiError(401, 'Session is no longer valid');

  const session = await prisma.refreshToken.findFirst({
    where: { id: payload.sid, userId: payload.sub, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!session) throw new ApiError(401, 'Session is no longer valid');

  const user = await prisma.user.findUnique({ where: { id: payload.sub } });
  if (!user) throw new ApiError(401, 'User no longer exists');
  if (!['SUPER_ADMIN', 'ADMIN'].includes(user.role)) throw new ApiError(403, 'You do not have permission to monitor live exams');
  if (user.status !== 'Active') throw new ApiError(403, 'Account is not active');
  if (user.role === 'ADMIN' && !user.organizationId) throw new ApiError(403, 'Account is not assigned to an organization');

  const settings = await getResolvedSettingsForUser(user);
  assertSessionWithinTimeout({ user, settings });
  return user;
};

// socket.io over raw `ws`: it automatically falls back to HTTP long-polling
// when a native WebSocket upgrade can't complete (some institutional/
// corporate networks block the Upgrade handshake specifically while
// allowing plain HTTPS through) — polling looks like ordinary AJAX to
// that kind of middlebox, so it gets through where a raw WS attempt didn't.
const startLiveMonitorSocket = (server) => {
  const allowedOrigins = parseAllowedOrigins();
  const corsOrigin = allowedOrigins.includes('*') ? true : allowedOrigins;

  const io = new Server(server, {
    path: '/ws/live-monitor',
    cors: { origin: corsOrigin, credentials: true },
    perMessageDeflate: false,
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.query?.token;
      socket.data.user = await authenticateSocket(Array.isArray(token) ? token[0] : token);
      next();
    } catch (error) {
      next(error instanceof ApiError ? error : new ApiError(401, 'Authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    let mode = 'both';
    let interval = null;

    const publish = async () => {
      try {
        const includeExams = mode === 'both' || mode === 'exams';
        const includeLogins = mode === 'both' || mode === 'logins';
        const [live, logins] = await Promise.all([
          includeExams ? buildLiveMonitorPayload(user) : Promise.resolve(undefined),
          includeLogins ? buildLiveLoginsPayload(user) : Promise.resolve(undefined),
        ]);
        socket.emit('live-monitor:update', {
          serverNow: new Date().toISOString(),
          ...(live ? { live } : {}),
          ...(logins ? { logins } : {}),
        });
      } catch (error) {
        logger.warn({ err: error, userId: user?.id }, 'live monitor socket publish failed');
        socket.emit('live-monitor:error', { message: 'Unable to refresh live monitor data' });
      }
    };

    const schedule = () => {
      clearInterval(interval);
      interval = setInterval(publish, Number(process.env.LIVE_MONITOR_WS_INTERVAL_MS) || 2000);
    };

    socket.on('live-monitor:subscribe', (message) => {
      mode = ['exams', 'logins', 'both'].includes(message?.mode) ? message.mode : 'both';
      publish();
    });

    // Acknowledgement round-trip for the client's own latency measurement —
    // just echoes back immediately, no work done.
    socket.on('live-monitor:ping', (_message, callback) => {
      if (typeof callback === 'function') callback({ serverNow: new Date().toISOString() });
    });

    socket.on('disconnect', () => clearInterval(interval));
    socket.emit('live-monitor:connected', { serverNow: new Date().toISOString() });
    publish();
    schedule();
  });

  return {
    close: () => io.close(),
  };
};

module.exports = { startLiveMonitorSocket };
