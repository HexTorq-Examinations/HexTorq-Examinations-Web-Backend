const prisma = require('../lib/prisma');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');

const normalizeYearOfStudy = (value) => {
  const year = Number(value);
  return Number.isInteger(year) ? year : null;
};

const toPublic = (c) => ({
  id: c.id,
  name: c.name,
  degreeLevel: c.degreeLevel,
  yearOfStudy: c.yearOfStudy,
  departmentId: c.departmentId,
  createdAt: c.createdAt,
  studentCount: c._count?.students,
});

const assertOwnedDepartment = async (departmentId, organizationId) => {
  const department = await prisma.department.findUnique({
    where: { id: departmentId },
    include: { school: { include: { batch: true } } },
  });
  if (!department || (organizationId && department.school.batch.organizationId !== organizationId)) {
    throw new ApiError(404, 'Department not found');
  }
  return department;
};

const list = asyncHandler(async (req, res) => {
  const { departmentId } = req.query;
  if (!departmentId) throw new ApiError(400, 'departmentId query param is required');
  await assertOwnedDepartment(departmentId, req.user.organizationId);

  const classes = await prisma.class.findMany({
    where: { departmentId },
    include: { _count: { select: { students: true } } },
    orderBy: { createdAt: 'desc' },
  });
  res.json(classes.map(toPublic));
});

const get = asyncHandler(async (req, res) => {
  const cls = await prisma.class.findUnique({
    where: { id: req.params.id },
    include: {
      _count: { select: { students: true } },
      department: { include: { school: { include: { batch: true } } } },
    },
  });
  if (!cls || (req.user.organizationId && cls.department.school.batch.organizationId !== req.user.organizationId)) {
    throw new ApiError(404, 'Class not found');
  }
  res.json({
    ...toPublic(cls),
    department: {
      id: cls.department.id,
      name: cls.department.name,
      school: {
        id: cls.department.school.id,
        name: cls.department.school.name,
        batch: { id: cls.department.school.batch.id, name: cls.department.school.batch.name },
      },
    },
  });
});

const create = asyncHandler(async (req, res) => {
  const { name, departmentId } = req.body;
  const yearOfStudy = normalizeYearOfStudy(req.body.yearOfStudy);
  const degreeLevel = req.body.degreeLevel || 'UG';
  if (!name || !departmentId || !yearOfStudy || yearOfStudy < 1 || yearOfStudy > 5 || !['UG', 'PG'].includes(degreeLevel)) {
    throw new ApiError(400, 'name, departmentId, degree level (UG or PG), and a year of study between 1 and 5 are required');
  }
  await assertOwnedDepartment(departmentId, req.user.organizationId);

  const cls = await prisma.class.create({ data: { name, departmentId, degreeLevel, yearOfStudy }, include: { _count: { select: { students: true } } } });
  res.status(201).json(toPublic(cls));
});

const assertOwnedClass = async (id, organizationId) => {
  const cls = await prisma.class.findUnique({
    where: { id },
    include: { department: { include: { school: { include: { batch: true } } } } },
  });
  if (!cls || (organizationId && cls.department.school.batch.organizationId !== organizationId)) {
    throw new ApiError(404, 'Class not found');
  }
  return cls;
};

const update = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { name } = req.body;
  const yearOfStudy = normalizeYearOfStudy(req.body.yearOfStudy);
  const degreeLevel = req.body.degreeLevel || 'UG';
  if (!name || !yearOfStudy || yearOfStudy < 1 || yearOfStudy > 5 || !['UG', 'PG'].includes(degreeLevel)) {
    throw new ApiError(400, 'name, degree level (UG or PG), and a year of study between 1 and 5 are required');
  }
  await assertOwnedClass(id, req.user.organizationId);
  const cls = await prisma.class.update({ where: { id }, data: { name, degreeLevel, yearOfStudy }, include: { _count: { select: { students: true } } } });
  res.json(toPublic(cls));
});

// Deleting a Class cascades to StudentProfile at the DB level, but that only
// removes the profile row — the student's User (login) account would be left
// behind with no profile. Delete the User explicitly first; deleting User
// cascades to StudentProfile (and everything else keyed off it) on its own.
const deleteStudentsInClasses = async (classIds) => {
  if (classIds.length === 0) return;
  const students = await prisma.user.findMany({
    where: { role: 'STUDENT', studentProfile: { classId: { in: classIds } } },
    select: { id: true },
  });
  if (students.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: students.map((s) => s.id) } } });
  }
};

const remove = asyncHandler(async (req, res) => {
  const { id } = req.params;
  await assertOwnedClass(id, req.user.organizationId);
  await deleteStudentsInClasses([id]);
  await prisma.class.delete({ where: { id } });
  res.json({ success: true });
});

module.exports = { list, get, create, update, remove, assertOwnedClass, deleteStudentsInClasses };
