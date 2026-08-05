const { buildJsonBuffer } = require('./tabularFiles');
const ApiError = require('./ApiError');

// Shared by every "/export" endpoint: rows are plain objects already keyed
// by human-readable column labels (in default display order), so a
// client-selected column subset is just a key filter — order preserved.
const sendTabularExport = async (res, { rows, allColumns, requestedColumns, format, filename }) => {
  const fmt = String(format || 'xlsx').toLowerCase();
  if (!['xlsx', 'csv'].includes(fmt)) throw new ApiError(400, 'format must be xlsx or csv');

  const columns = requestedColumns && requestedColumns.length
    ? requestedColumns.filter((c) => allColumns.includes(c))
    : allColumns;
  if (columns.length === 0) throw new ApiError(400, 'No valid columns selected');

  const filteredRows = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? ''])));
  const buffer = await buildJsonBuffer(filteredRows, filename.slice(0, 31), fmt);

  const mime = fmt === 'xlsx'
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.${fmt}"`);
  res.send(buffer);
};

// Parses the shared `?format=xlsx|csv&columns=a,b,c` query params.
const parseExportQuery = (req) => ({
  format: req.query.format,
  requestedColumns: typeof req.query.columns === 'string' && req.query.columns.length > 0
    ? req.query.columns.split(',').map((c) => c.trim()).filter(Boolean)
    : undefined,
});

module.exports = { sendTabularExport, parseExportQuery };
