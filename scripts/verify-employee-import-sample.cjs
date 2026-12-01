// Parser-only validation: never opens a database or persists sample records.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
require('ts-node/register');
const {
  parseEmployeeImportFile,
} = require('../src/employee/employee-import.parser');
const filename = process.argv[2];
if (!filename)
  throw new Error(
    'Informe o caminho local da planilha para conferir somente o parser.',
  );
const data = fs.readFileSync(filename);
const before = createHash('sha256').update(data).digest('hex');
const rows = parseEmployeeImportFile({
  buffer: data,
  originalName: filename,
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});
const after = createHash('sha256')
  .update(fs.readFileSync(filename))
  .digest('hex');
if (before !== after) throw new Error('A planilha original foi alterada.');
const report = {
  totalRows: rows.length,
  validRows: rows.filter((r) => !r.rowErrorCode).length,
  cases: rows.map((r) => ({
    rowNumber: r.rowNumber,
    contractType: r.contractType,
    validity: r.validityPending
      ? 'PENDING_EXTENSION'
      : r.validUntil
        ? 'UNTIL_DATE'
        : 'INDETERMINATE',
    errorCode: r.rowErrorCode,
  })),
  sourceUnchanged: before === after,
  sha256: before,
};
console.log(JSON.stringify(report, null, 2));
if (report.validRows !== report.totalRows) process.exitCode = 1;
