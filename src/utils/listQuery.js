const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

function parseListQuery(query, { sortable = {}, defaultSort = 'createdAt', defaultOrder = 'desc' } = {}) {
  const requestedPage = Number.parseInt(query.page, 10);
  const requestedPageSize = Number.parseInt(query.pageSize, 10);
  const page = Number.isFinite(requestedPage) ? Math.max(1, requestedPage) : 1;
  const pageSize = Number.isFinite(requestedPageSize)
    ? Math.min(MAX_PAGE_SIZE, Math.max(1, requestedPageSize))
    : DEFAULT_PAGE_SIZE;
  const sortBy = Object.hasOwn(sortable, query.sortBy) ? query.sortBy : defaultSort;
  const order = query.order === 'asc' ? 'asc' : defaultOrder;

  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize, sortBy, order, orderBy: sortable[sortBy] || { [defaultSort]: defaultOrder } };
}

function paginated(data, total, query) {
  return {
    data,
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

function applySortOrder(orderBy, order) {
  const [field, value] = Object.entries(orderBy)[0] || [];
  if (!field) return orderBy;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { [field]: applySortOrder(value, order) };
  }
  return { [field]: order };
}

module.exports = { parseListQuery, paginated, applySortOrder, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };
