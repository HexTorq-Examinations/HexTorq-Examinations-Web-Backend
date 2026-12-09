const prisma = require('../lib/prisma');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { assertOwnedClass } = require('./classes.controller');
const { ensureClassGroupConversation, postSystemMessage } = require('./messaging.controller');
const { DateTime } = require('luxon');
const { getResolvedSettingsForUser } = require('../utils/platformSettings');
const { extendAttemptsForMapping } = require('../services/attemptDeadlineSync');
const { sendTabularExport, parseExportQuery } = require('../utils/tabularExport');
const { parseListQuery, paginated, applySortOrder } = require('../utils/listQuery');

const toPublic = (m) => {
  const start = DateTime.fromJSDate(m.startAt, { zone: 'utc' }).setZone(m.timezone);
  const end = DateTime.fromJSDate(m.endAt, { zone: 'utc' }).setZone(m.timezone);
  return ({
  id: m.id,
  examId: m.examId,
  examTitle: m.exam?.title,
  examSubject: m.exam?.subject,
  examDuration: m.exam?.duration,
  examTotalMarks: m.exam?.totalMarks,
  examQuestionCount: m.exam?._count?.questions ?? 0,
  examMaxViolations: m.exam?.maxViolations,
  examCalculatorEnabled: m.exam?.calculatorEnabled,
  examIsTest: m.exam?.isTestExam,
  classId: m.classId,
  className: m.class?.name,
  date: start.toISODate(),
  startTime: start.toFormat('HH:mm'),
  endTime: end.toFormat('HH:mm'),
  timezone: m.timezone,
  startAt: m.startAt.toISOString(),
  endAt: m.endAt.toISOString(),
  hall: m.hall,
  status: m.status,
  graceMinutes: m.graceMinutes,
   createdAt: m.createdAt,
   assignedStudentCount: m._count?.studentAssignments ?? 0,
  });
};

const buildWindow = (date, startTime, endTime, timezone) => {
  const start = DateTime.fromISO(`${date}T${startTime}`, { zone: timezone });
  const end = DateTime.fromISO(`${date}T${endTime}`, { zone: timezone });
  if (!start.isValid || !end.isValid) throw new ApiError(400, 'Invalid exam date, time, or timezone');
  if (end <= start) throw new ApiError(400, 'Exam end time must be after its start time');
  return { startAt: start.toUTC().toJSDate(), endAt: end.toUTC().toJSDate() };
};

const assertNoOverlap = async ({ classId, startAt, endAt, excludeId, confirmed }) => {
  const conflicts = await prisma.examMapping.findMany({
    where: {
      classId,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      startAt: { lt: endAt },
      endAt: { gt: startAt },
      status: { not: 'Cancelled' },
    },
    include: { exam: { select: { title: true } } },
  });
  if (conflicts.length > 0 && !confirmed) {
    throw new ApiError(409, 'This schedule overlaps another exam for the same class. Confirm to schedule it anyway.', 'SCHEDULE_OVERLAP', conflicts.map((conflict) => ({
      id: conflict.id,
      examTitle: conflict.exam.title,
      startAt: conflict.startAt,
      endAt: conflict.endAt,
    })));
  }
};

const assertOwnedExam = async (examId, organizationId) => {
  const exam = await prisma.exam.findUnique({ where: { id: examId }, include: { organization: true } });
  if (!exam || (organizationId && exam.organizationId !== organizationId)) {
    throw new ApiError(404, 'Exam not found');
  }
  return exam;
};

// GET /api/exam-mappings?examId=&classId=
const list = asyncHandler(async (req, res) => {
  const { examId, classId } = req.query;
  const where = {};
  if (req.user.role === 'ADMIN' && req.user.organizationId) {
    where.exam = { organizationId: req.user.organizationId };
  }
  if (examId) {
    await assertOwnedExam(examId, req.user.organizationId);
    where.examId = examId;
  }
  if (classId) {
    await assertOwnedClass(classId, req.user.organizationId);
    where.classId = classId;
  }

  const include = { exam: { include: { _count: { select: { questions: true } } } }, class: true, _count: { select: { studentAssignments: true } } };
  if (req.query.page === undefined && req.query.pageSize === undefined) {
    const mappings = await prisma.examMapping.findMany({ where, include, orderBy: { startAt: 'asc' } });
    return res.json(mappings.map(toPublic));
  }

  const search = String(req.query.search || '').trim();
  const tab = ['active', 'test', 'archived'].includes(req.query.tab) ? req.query.tab : 'active';
  const now = new Date();
  const baseExam = where.exam || {};
  const tabConditions = tab === 'test'
    ? [{ exam: { ...baseExam, isTestExam: true } }]
    : tab === 'archived'
      ? [{ exam: { ...baseExam, isTestExam: false } }, { endAt: { lt: now } }]
      : [{ exam: { ...baseExam, isTestExam: false } }, { endAt: { gte: now } }];
  const searchConditions = search ? [{ OR: [{ exam: { ...baseExam, title: { contains: search, mode: 'insensitive' } } }, { class: { name: { contains: search, mode: 'insensitive' } } }, { hall: { contains: search, mode: 'insensitive' } }] }] : [];
  const pagedWhere = { AND: [...tabConditions, ...searchConditions] };
  const listQuery = parseListQuery(req.query, {
    sortable: { examTitle: { exam: { title: 'asc' } }, className: { class: { name: 'asc' } }, date: { startAt: 'asc' }, startTime: { startAt: 'asc' }, hall: { hall: 'asc' }, status: { status: 'asc' } },
  });
  listQuery.orderBy = applySortOrder(listQuery.orderBy, listQuery.order);
  const [mappings, total, testCount, archivedCount, activeCount] = await prisma.$transaction([
    prisma.examMapping.findMany({ where: pagedWhere, include, orderBy: listQuery.orderBy, skip: listQuery.skip, take: listQuery.take }),
    prisma.examMapping.count({ where: pagedWhere }),
    prisma.examMapping.count({ where: { exam: { ...(where.exam || {}), isTestExam: true } } }),
    prisma.examMapping.count({ where: { exam: { ...(where.exam || {}), isTestExam: false }, endAt: { lt: now } } }),
    prisma.examMapping.count({ where: { exam: { ...(where.exam || {}), isTestExam: false }, endAt: { gte: now } } }),
  ]);
  res.json({ ...paginated(mappings.map(toPublic), total, listQuery), counts: { active: activeCount, test: testCount, archived: archivedCount } });
});

const MAPPING_EXPORT_COLUMNS = ['Exam', 'Class', 'Date', 'Start Time', 'End Time', 'Timezone', 'Hall', 'Status', 'Grace (min)'];

const exportMappings = asyncHandler(async (req, res) => {
  const { examId, classId } = req.query;
  const where = {};
  if (req.user.role === 'ADMIN' && req.user.organizationId) {
    where.exam = { organizationId: req.user.organizationId };
  }
  if (examId) {
    await assertOwnedExam(examId, req.user.organizationId);
    where.examId = examId;
  }
  if (classId) {
    await assertOwnedClass(classId, req.user.organizationId);
    where.classId = classId;
  }

  const mappings = await prisma.examMapping.findMany({
    where,
    include: { exam: { include: { _count: { select: { questions: true } } } }, class: true },
    orderBy: { startAt: 'asc' },
  }).then((rows) => rows.map(toPublic));

  const rows = mappings.map((m) => ({
    'Exam': m.examTitle,
    'Class': m.className,
    'Date': m.date,
    'Start Time': m.startTime,
    'End Time': m.endTime,
    'Timezone': m.timezone,
    'Hall': m.hall,
    'Status': m.status,
    'Grace (min)': m.graceMinutes,
  }));
  const { format, requestedColumns } = parseExportQuery(req);
  await sendTabularExport(res, { rows, allColumns: MAPPING_EXPORT_COLUMNS, requestedColumns, format, filename: 'exam-mappings' });
});

const create = asyncHandler(async (req, res) => {
  const { examId, classId, classSelections, date, startTime, endTime, hall, status, graceMinutes, confirmOverlap = false } = req.body;
  const selections = Array.isArray(classSelections) && classSelections.length ? classSelections : classId ? [{ classId, studentIds: null }] : [];
  if (!examId || !selections.length || !date || !startTime || !endTime) throw new ApiError(400, 'Exam, students, date, start time, and end time are required');
  const exam = await assertOwnedExam(examId, req.user.organizationId);
  if (exam.status !== 'Published') throw new ApiError(400, 'Publish the exam before mapping it to students');
  const timezone = exam.organization?.timezone || 'Asia/Kolkata';
  const { startAt, endAt } = buildWindow(date, startTime, endTime, timezone);
  const settings = await getResolvedSettingsForUser(req.user);
  const resolvedGraceMinutes = graceMinutes === undefined || graceMinutes === null || graceMinutes === '' ? settings.defaultGraceMinutes : Math.max(0, Number(graceMinutes) || 0);

  for (const selection of selections) {
    if (!selection?.classId || (Array.isArray(classSelections) && (!Array.isArray(selection.studentIds) || !selection.studentIds.length))) throw new ApiError(400, 'Select at least one student for every selected class');
    await assertOwnedClass(selection.classId, req.user.organizationId);
    if (Array.isArray(selection.studentIds)) {
      const ids = [...new Set(selection.studentIds)];
      const count = await prisma.user.count({ where: { id: { in: ids }, role: 'STUDENT', studentProfile: { classId: selection.classId } } });
      if (count !== ids.length) throw new ApiError(400, 'A selected student does not belong to the selected class');
    }
    const existing = await prisma.examMapping.findUnique({ where: { examId_classId: { examId, classId: selection.classId } } });
    await assertNoOverlap({ classId: selection.classId, startAt, endAt, excludeId: existing?.id, confirmed: confirmOverlap });
  }

  const mappings = await prisma.$transaction(async (tx) => Promise.all(selections.map(async (selection) => {
    const saved = await tx.examMapping.upsert({
      where: { examId_classId: { examId, classId: selection.classId } },
      update: { date: startAt, startTime, endTime, timezone, startAt, endAt, graceMinutes: resolvedGraceMinutes, hall: hall || 'Virtual', status: status || 'Scheduled' },
      create: { examId, classId: selection.classId, date: startAt, startTime, endTime, timezone, startAt, endAt, graceMinutes: resolvedGraceMinutes, hall: hall || 'Virtual', status: status || 'Scheduled' },
      include: { exam: { include: { _count: { select: { questions: true } } } }, class: true, _count: { select: { studentAssignments: true } } },
    });
    if (Array.isArray(selection.studentIds)) {
      await tx.examMappingStudent.deleteMany({ where: { mappingId: saved.id } });
      await tx.examMappingStudent.createMany({ data: [...new Set(selection.studentIds)].map((userId) => ({ mappingId: saved.id, userId })) });
    }
    const conversationId = await ensureClassGroupConversation(selection.classId, req.user.id, tx);
    await postSystemMessage(conversationId, req.user.id, `Exam scheduled: "${exam.title}" on ${date} from ${startTime} to ${endTime} (${timezone}).`, tx);
    return saved;
  })));
  res.status(201).json({ mappings: mappings.map(toPublic) });
});

const assertOwnedMapping = async (id, organizationId) => {
  const mapping = await prisma.examMapping.findUnique({ where: { id }, include: { exam: true } });
  if (!mapping || (organizationId && mapping.exam.organizationId !== organizationId)) {
    throw new ApiError(404, 'Exam mapping not found');
  }
  return mapping;
};

const update = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { date, startTime, endTime, hall, status, graceMinutes, confirmOverlap = false } = req.body;
  const existingMapping = await assertOwnedMapping(id, req.user.organizationId);
  const existingStart = DateTime.fromJSDate(existingMapping.startAt, { zone: 'utc' }).setZone(existingMapping.timezone);
  const nextDate = date || existingStart.toISODate();
  const nextStartTime = startTime || existingStart.toFormat('HH:mm');
  const nextEndTime = endTime || DateTime.fromJSDate(existingMapping.endAt, { zone: 'utc' }).setZone(existingMapping.timezone).toFormat('HH:mm');
  const window = buildWindow(nextDate, nextStartTime, nextEndTime, existingMapping.timezone);
  await assertNoOverlap({ classId: existingMapping.classId, ...window, excludeId: id, confirmed: confirmOverlap });

  const resolvedGraceMinutes = graceMinutes !== undefined ? Math.max(0, Number(graceMinutes) || 0) : existingMapping.graceMinutes;
  const isWindowExtended = window.endAt.getTime() > existingMapping.endAt.getTime()
    || resolvedGraceMinutes > existingMapping.graceMinutes;

  const mapping = await prisma.$transaction(async (tx) => {
    const saved = await tx.examMapping.update({
      where: { id },
      data: { date: window.startAt, startTime, endTime, startAt: window.startAt, endAt: window.endAt, graceMinutes: graceMinutes !== undefined ? Math.max(0, Number(graceMinutes) || 0) : undefined, hall, status },
      include: { exam: { include: { _count: { select: { questions: true } } } }, class: true },
    });
    const conversationId = await ensureClassGroupConversation(saved.classId, req.user.id, tx);
    await postSystemMessage(conversationId, req.user.id, `Exam schedule updated: "${existingMapping.exam.title}" is on ${nextDate} from ${nextStartTime} to ${nextEndTime} (${saved.timezone})${saved.hall ? ` at ${saved.hall}` : ''}.`, tx);
    return saved;
  });

  // Widening the window (later end time or more grace) should actually give
  // students already sitting the exam more time — including reopening anyone
  // who already submitted (manually or via auto-submit) if there's genuinely
  // more time now. See services/attemptDeadlineSync.js for exactly what this covers.
  const syncResult = isWindowExtended ? await extendAttemptsForMapping(mapping) : { extended: 0, reopened: 0 };

  res.json({ ...toPublic(mapping), attemptsExtended: syncResult.extended, attemptsReopened: syncResult.reopened });
});

const remove = asyncHandler(async (req, res) => {
  const { id } = req.params;
  await assertOwnedMapping(id, req.user.organizationId);
  await prisma.examMapping.delete({ where: { id } });
  res.json({ success: true });
});

// GET /api/exam-mappings/mine — for the logged-in STUDENT, mappings for their own class
const mine = asyncHandler(async (req, res) => {
  const profile = await prisma.studentProfile.findUnique({ where: { userId: req.user.id } });
  if (!profile) return res.json([]);

  const mappings = await prisma.examMapping.findMany({
    where: { classId: profile.classId, exam: { status: 'Published' }, OR: [{ studentAssignments: { none: {} } }, { studentAssignments: { some: { userId: req.user.id } } }] },
    include: { exam: { include: { _count: { select: { questions: true } } } }, class: true, _count: { select: { studentAssignments: true } } },
    orderBy: { startAt: 'asc' },
  });
  res.json(mappings.map(toPublic));
});

module.exports = { list, create, update, remove, mine, exportMappings };
