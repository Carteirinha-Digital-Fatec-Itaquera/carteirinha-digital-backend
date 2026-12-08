import { HttpStatus } from '@nestjs/common';
import { parse as parseCsv } from 'csv-parse/sync';
import * as XLSX from 'xlsx';
import { isEmail } from 'class-validator';
import {
  assertValidDateRange,
  normalizeDisplayText,
  normalizeEmail,
  normalizeOptionalCode,
  normalizeOptionalText,
  parseIsoDateOnly,
  throwEmployeeError,
} from './employee.errors';

export const EMPLOYEE_IMPORT_SCHEMA_VERSION = '1.0';
export const EMPLOYEE_IMPORT_SHEET_NAME = 'Funcionarios';
export const OFFICIAL_EMPLOYEE_IMPORT_SHEET = 'Dados Carteirinha Digital';
export const OFFICIAL_EMPLOYEE_IMPORT_COLUMNS = [
  'matr',
  'nome',
  'contrato',
  'emprego',
  'admissão',
  'validade máxima',
  'e-mail institucional',
];
export const EMPLOYEE_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2MB
export const EMPLOYEE_IMPORT_MAX_ROWS = 1000;
export const EMPLOYEE_IMPORT_MAX_COLS = 30;
// SheetJS exposes SSF as any; constrain the two documented APIs at this boundary.
const ssf = XLSX.SSF as {
  parse_date_code: (
    serial: number,
  ) => { y: number; m: number; d: number } | null;
  format: (format: string, value: number) => string;
};

export const EMPLOYEE_IMPORT_COLUMNS = [
  'funcionario_id',
  'funcao_id',
  'nome_completo',
  'nome_social',
  'email',
  'matricula_funcional',
  'rg',
  'data_admissao',
  'funcao',
  'inicio_funcao',
  'fim_funcao',
  'funcao_ativa',
] as const;

export interface ParsedEmployeeImportRow {
  sourceModel?: 'FATEC';
  contractType?: string | null;
  validityPending?: boolean;
  rowNumber: number;
  funcionarioId: string | null;
  funcaoId: string | null;
  name: string | null;
  socialName: string | null;
  email: string | null;
  registrationNumber: string | null;
  rg: string | null;
  admissionDate: string | null;
  assignmentTitle: string | null;
  startsOn: string | null;
  validUntil: string | null;
  active: boolean | null;
  activeDefaulted: boolean;
  rowErrorCode: string | null;
  rowErrorMessage: string | null;
}

export function neutralizeFormula(value: string): string {
  if (/^[=+\-@\t\r]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

function isZipBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  );
}

function detectDelimiter(headerLine: string): ',' | ';' {
  const commaCount = (headerLine.match(/,/g) ?? []).length;
  const semiCount = (headerLine.match(/;/g) ?? []).length;
  return semiCount > commaCount ? ';' : ',';
}

function cellToString(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val instanceof Date) return val.toISOString();
  return '';
}

function parseCellDateValue(raw: unknown, fieldName: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getUTCFullYear();
    const m = String(raw.getUTCMonth() + 1).padStart(2, '0');
    const d = String(raw.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = ssf.parse_date_code(raw);
    if (raw < 1 || Math.floor(raw) === 60)
      throw new Error(`Data inválida em ${fieldName}`);
    if (!parsed || !parsed.y || !parsed.m || !parsed.d) {
      throw new Error(`Data inválida em ${fieldName}`);
    }
    const iso = `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    return parseIsoDateOnly(iso, fieldName).toISOString().slice(0, 10);
  }
  if (typeof raw !== 'string') throw new Error(`Data inválida em ${fieldName}`);
  const str = raw.trim();
  if (!str) return null;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(str)) {
    throw new Error(
      `Data ambígua em ${fieldName}: "${str}". Use o formato ISO YYYY-MM-DD.`,
    );
  }
  const parsed = parseIsoDateOnly(str, fieldName);
  return parsed.toISOString().slice(0, 10);
}

function parseActiveFlag(raw: unknown): {
  value: boolean | null;
  defaulted: boolean;
} {
  if (raw === undefined || raw === null)
    return { value: null, defaulted: false };
  const text = cellToString(raw).trim().toUpperCase();
  if (!text) return { value: null, defaulted: false };
  if (text === 'SIM' || text === 'TRUE' || text === '1') {
    return { value: true, defaulted: false };
  }
  if (text === 'NAO' || text === 'NÃO' || text === 'FALSE' || text === '0') {
    return { value: false, defaulted: false };
  }
  throw new Error(
    `Valor inválido para funcao_ativa: "${text}". Use SIM ou NAO.`,
  );
}

function validateHeaders(headers: string[]): void {
  const normalized = headers.map((h) => h.trim().toLowerCase());
  const required = ['nome_completo', 'email', 'data_admissao', 'funcao'];
  const hasAny = required.some((col) => normalized.includes(col));
  if (
    new Set(normalized.filter(Boolean)).size !==
    normalized.filter(Boolean).length
  )
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Cabeçalhos duplicados.',
    );
  if (!hasAny || normalized.length > EMPLOYEE_IMPORT_MAX_COLS) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Cabeçalho da planilha incompatível com o modelo 1.0.',
    );
  }
  const allowed = new Set<string>(EMPLOYEE_IMPORT_COLUMNS);
  for (const col of normalized) {
    if (col && !allowed.has(col)) {
      throwEmployeeError(
        HttpStatus.BAD_REQUEST,
        'IMPORT_SCHEMA_INVALID',
        `Coluna desconhecida no modelo 1.0: "${col}".`,
      );
    }
  }
}

function normalizeRecord(
  rowNumber: number,
  rawMap: Record<string, unknown>,
): ParsedEmployeeImportRow {
  const readStr = (key: string): string | null => {
    const val = rawMap[key];
    if (val === undefined || val === null) return null;
    const s = cellToString(val).trim();
    return s.length > 0 ? s : null;
  };

  for (const [key, val] of Object.entries(rawMap)) {
    if (typeof val === 'string' && /^[=]/.test(val.trim())) {
      return {
        rowNumber,
        funcionarioId: null,
        funcaoId: null,
        name: null,
        socialName: null,
        email: null,
        registrationNumber: null,
        rg: null,
        admissionDate: null,
        assignmentTitle: null,
        startsOn: null,
        validUntil: null,
        active: null,
        activeDefaulted: false,
        rowErrorCode: 'FORMULA_NOT_ALLOWED',
        rowErrorMessage: `Fórmula não permitida na coluna ${key}.`,
      };
    }
  }

  try {
    const funcionarioId = readStr('funcionario_id');
    const funcaoId = readStr('funcao_id');
    const rawName = readStr('nome_completo');
    const rawSocial = readStr('nome_social');
    const rawEmail = readStr('email');
    const rawReg = readStr('matricula_funcional');
    const rawRg = readStr('rg');
    if (
      rawReg &&
      (rawReg.length > 40 || rawReg.startsWith('[MATRÍCULA NUMÉRICA AMBÍGUA'))
    )
      throw new Error(
        rawReg.startsWith('[MATRÍCULA')
          ? rawReg.slice(1, -1)
          : 'Matrícula funcional deve ter no máximo 40 caracteres.',
      );
    const admissionDate = parseCellDateValue(
      rawMap['data_admissao'],
      'data_admissao',
    );
    const rawTitle = readStr('funcao');
    const startsOn = parseCellDateValue(
      rawMap['inicio_funcao'],
      'inicio_funcao',
    );
    const validUntil = parseCellDateValue(rawMap['fim_funcao'], 'fim_funcao');

    if (startsOn && validUntil) {
      assertValidDateRange(
        parseIsoDateOnly(startsOn, 'inicio_funcao'),
        parseIsoDateOnly(validUntil, 'fim_funcao'),
      );
    }

    const activeParsed = parseActiveFlag(rawMap['funcao_ativa']);

    const email = rawEmail ? normalizeEmail(rawEmail) : null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error(`E-mail inválido: "${email}"`);
    }

    return {
      rowNumber,
      funcionarioId,
      funcaoId,
      name: rawName ? normalizeDisplayText(rawName) : null,
      socialName: rawSocial ? normalizeOptionalText(rawSocial) : null,
      email,
      registrationNumber: rawReg ? normalizeOptionalCode(rawReg) : null,
      rg: rawRg ? normalizeOptionalCode(rawRg) : null,
      admissionDate,
      assignmentTitle: rawTitle ? normalizeDisplayText(rawTitle) : null,
      startsOn,
      validUntil,
      active: activeParsed.value,
      activeDefaulted: activeParsed.defaulted,
      rowErrorCode: null,
      rowErrorMessage: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Linha inválida';
    return {
      rowNumber,
      funcionarioId: readStr('funcionario_id'),
      funcaoId: readStr('funcao_id'),
      name: null,
      socialName: null,
      email: readStr('email')
        ? normalizeEmail(readStr('email') as string)
        : null,
      registrationNumber: readStr('matricula_funcional')?.startsWith(
        '[MATRÍCULA',
      )
        ? null
        : readStr('matricula_funcional'),
      rg: null,
      admissionDate: null,
      assignmentTitle: null,
      startsOn: null,
      validUntil: null,
      active: null,
      activeDefaulted: false,
      rowErrorCode: 'INVALID_ROW',
      rowErrorMessage: msg,
    };
  }
}

export function parseEmployeeImportFile(params: {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
}): ParsedEmployeeImportRow[] {
  const { buffer, originalName } = params;
  if (!buffer || buffer.length === 0) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Arquivo vazio.',
    );
  }
  if (buffer.length > EMPLOYEE_IMPORT_MAX_FILE_BYTES) {
    throwEmployeeError(
      HttpStatus.PAYLOAD_TOO_LARGE,
      'FILE_TOO_LARGE',
      'Arquivo excede o limite de 2 MB.',
    );
  }

  const lowerName = originalName.toLowerCase();
  if (lowerName.endsWith('.xlsm') || lowerName.endsWith('.xlsb')) {
    throwEmployeeError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'FILE_TYPE_NOT_ALLOWED',
      'Arquivos com macro (.xlsm/.xlsb) não são permitidos.',
    );
  }

  const isZip = isZipBuffer(buffer);
  if (lowerName.endsWith('.xlsx')) {
    if (!isZip) {
      throwEmployeeError(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'FILE_TYPE_NOT_ALLOWED',
        'Arquivo .xlsx inválido ou renomeado.',
      );
    }
    try {
      return parseXlsxImport(buffer);
    } catch (error) {
      if (error instanceof Error && 'getStatus' in error) throw error;
      throwEmployeeError(
        HttpStatus.BAD_REQUEST,
        'IMPORT_SCHEMA_INVALID',
        'Não foi possível ler o XLSX. Verifique o formato e as datas do arquivo.',
      );
    }
  }

  if (lowerName.endsWith('.csv')) {
    if (isZip) {
      throwEmployeeError(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'FILE_TYPE_NOT_ALLOWED',
        'Arquivo ZIP/XLSX renomeado para .csv não é permitido.',
      );
    }
    return parseCsvImport(buffer);
  }

  throwEmployeeError(
    HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    'FILE_TYPE_NOT_ALLOWED',
    'Formato não suportado. Envie .csv ou .xlsx.',
  );
}

function parseCsvImport(buffer: Buffer): ParsedEmployeeImportRow[] {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = detectDelimiter(firstLine);

  let records: Array<Record<string, string>>;
  try {
    records = parseCsv(text, {
      columns: (headers: string[]) => {
        validateHeaders(headers);
        return headers.map((h) => h.trim().toLowerCase());
      },
      delimiter,
      skip_empty_lines: true,
      trim: true,
      to: EMPLOYEE_IMPORT_MAX_ROWS + 1,
    });
  } catch (err) {
    if (err instanceof Error && 'getStatus' in err) throw err;
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Falha ao ler CSV. Verifique codificação UTF-8 e delimitadores.',
    );
  }

  if (records.length === 0) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Planilha não contém linhas de dados.',
    );
  }
  if (records.length > EMPLOYEE_IMPORT_MAX_ROWS) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      `Limite máximo de ${EMPLOYEE_IMPORT_MAX_ROWS} linhas excedido.`,
    );
  }

  return records.map((rec, idx) => normalizeRecord(idx + 2, rec));
}

function parseXlsxImport(buffer: Buffer): ParsedEmployeeImportRow[] {
  assertSafeXlsxArchive(buffer);
  const start = Date.now();
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellFormula: true,
    cellDates: false,
    cellNF: true,
    bookVBA: true,
    sheetRows: EMPLOYEE_IMPORT_MAX_ROWS + 2,
  });

  if (Date.now() - start > 5000) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Tempo limite de leitura da planilha excedido.',
    );
  }

  if (workbook.vbaraw) {
    throwEmployeeError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'FILE_TYPE_NOT_ALLOWED',
      'Planilhas com macros não são permitidas.',
    );
  }

  const official = Boolean(workbook.Sheets[OFFICIAL_EMPLOYEE_IMPORT_SHEET]);
  if (official && workbook.Sheets[EMPLOYEE_IMPORT_SHEET_NAME])
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Envie apenas um modelo por arquivo.',
    );
  const sheet =
    workbook.Sheets[
      official ? OFFICIAL_EMPLOYEE_IMPORT_SHEET : EMPLOYEE_IMPORT_SHEET_NAME
    ];
  if (!sheet) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      `Aba obrigatória "${EMPLOYEE_IMPORT_SHEET_NAME}" não encontrada.`,
    );
  }

  const ref = sheet['!ref'];
  if (!ref) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Aba Funcionarios está vazia.',
    );
  }

  const range = XLSX.utils.decode_range(ref);
  if (range.e.c - range.s.c + 1 > EMPLOYEE_IMPORT_MAX_COLS) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Quantidade de colunas excede o limite do modelo.',
    );
  }
  if (range.e.r - range.s.r > EMPLOYEE_IMPORT_MAX_ROWS) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      `Limite máximo de ${EMPLOYEE_IMPORT_MAX_ROWS} linhas excedido.`,
    );
  }

  // Reject formulas or external links anywhere in the sheet range
  for (const addr of Object.keys(sheet)) {
    if (addr.startsWith('!')) continue;
    const cell = sheet[addr] as XLSX.CellObject;
    if (cell.f || cell.l) {
      throwEmployeeError(
        HttpStatus.BAD_REQUEST,
        'IMPORT_SCHEMA_INVALID',
        `Fórmulas ou links externos não são permitidos (célula ${addr}).`,
      );
    }
  }

  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: null,
  });

  if (rows.length < 2) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Planilha não contém linhas de dados.',
    );
  }

  const headers = (rows[0] ?? []).map((h) =>
    cellToString(h).trim().toLowerCase(),
  );
  if (official) {
    const actual = headers.filter(Boolean);
    if (
      actual.length !== 7 ||
      new Set(actual).size !== 7 ||
      OFFICIAL_EMPLOYEE_IMPORT_COLUMNS.some((h) => !actual.includes(h))
    )
      throwEmployeeError(
        HttpStatus.BAD_REQUEST,
        'IMPORT_SCHEMA_INVALID',
        'O modelo oficial exige as sete colunas: Matr, Nome, Contrato, Emprego, Admissão, Validade máxima e e-mail institucional.',
      );
  } else validateHeaders(headers);

  const parsed: ParsedEmployeeImportRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const rowArr = rows[i] ?? [];
    const isEmpty = rowArr.every(
      (v) => v === null || v === undefined || cellToString(v).trim() === '',
    );
    if (isEmpty) continue;
    if (parsed.length >= EMPLOYEE_IMPORT_MAX_ROWS) {
      throwEmployeeError(
        HttpStatus.BAD_REQUEST,
        'IMPORT_SCHEMA_INVALID',
        `Limite máximo de ${EMPLOYEE_IMPORT_MAX_ROWS} linhas excedido.`,
      );
    }

    const obj: Record<string, unknown> = {};
    headers.forEach((h, colIdx) => {
      if (h) {
        // sheet_to_json may turn styled numeric dates into local Date objects.
        // Read the original numeric serial, never the formatted/cached display.
        const cell = sheet[
          XLSX.utils.encode_cell({ r: range.s.r + i, c: range.s.c + colIdx })
        ] as XLSX.CellObject | undefined;
        obj[h] = cell?.v ?? null;
      }
    });
    if (!official) {
      const col = headers.indexOf('matricula_funcional');
      if (col >= 0)
        obj.matricula_funcional = readRegistrationCell(
          sheet[
            XLSX.utils.encode_cell({ r: range.s.r + i, c: range.s.c + col })
          ] as XLSX.CellObject | undefined,
        );
    }
    if (official) {
      const regCol = headers.indexOf('matr');
      const regCell = sheet[
        XLSX.utils.encode_cell({ r: range.s.r + i, c: range.s.c + regCol })
      ] as XLSX.CellObject | undefined;
      if (
        regCell?.t === 'n' &&
        typeof regCell.v === 'number' &&
        Number.isSafeInteger(regCell.v) &&
        typeof regCell.z === 'string' &&
        /^0{1,40}$/.test(regCell.z)
      )
        obj.matr = ssf.format(regCell.z, regCell.v);
      else obj.matr = readRegistrationCell(regCell);
      const record = normalizeOfficialRecord(
        range.s.r + i + 1,
        obj,
        Boolean(workbook.Workbook?.WBProps?.date1904),
      );
      if (
        rowArr.some(
          (value, column) =>
            !headers[column] &&
            value !== null &&
            value !== undefined &&
            cellToString(value).trim() !== '',
        )
      ) {
        record.rowErrorCode = 'UNMAPPED_COLUMN';
        record.rowErrorMessage =
          'Linha possui dados em coluna sem cabeçalho. Corrija a planilha.';
      }
      parsed.push(record);
    } else {
      if (workbook.Workbook?.WBProps?.date1904)
        for (const key of ['data_admissao', 'inicio_funcao', 'fim_funcao'])
          if (typeof obj[key] === 'number') obj[key] = obj[key] + 1462;
      parsed.push(normalizeRecord(range.s.r + i + 1, obj));
    }
  }

  if (parsed.length === 0) {
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Planilha não contém linhas de dados.',
    );
  }

  return parsed;
}

export function buildEmployeeImportTemplateCsv(): string {
  const header = EMPLOYEE_IMPORT_COLUMNS.join(',');
  const example1 = [
    '',
    '',
    'Pessoa de Demonstração',
    '',
    'pessoa@example.test',
    '001234',
    '',
    '2024-02-01',
    'Docente',
    '',
    '',
    'SIM',
  ].join(',');
  const example2 = [
    '',
    '',
    'Pessoa de Demonstração',
    '',
    'pessoa@example.test',
    '001234',
    '',
    '2024-02-01',
    'Coordenador de DSM',
    '2026-01-01',
    '2026-12-20',
    'SIM',
  ].join(',');
  return `\uFEFF${header}\n${example1}\n${example2}\n`;
}

export function buildEmployeeImportTemplateXlsx(): Buffer {
  const wb = XLSX.utils.book_new();
  const data = [
    [...EMPLOYEE_IMPORT_COLUMNS],
    [
      '',
      '',
      'Pessoa de Demonstração',
      '',
      'pessoa@example.test',
      '001234',
      '',
      '2024-02-01',
      'Docente',
      '',
      '',
      'SIM',
    ],
    [
      '',
      '',
      'Pessoa de Demonstração',
      '',
      'pessoa@example.test',
      '001234',
      '',
      '2024-02-01',
      'Coordenador de DSM',
      '2026-01-01',
      '2026-12-20',
      'SIM',
    ],
  ];
  const ws = XLSX.utils.aoa_to_sheet(data);
  // Force matricula_funcional column (F) as text to preserve leading zeros
  for (const addr of ['F2', 'F3']) {
    const cell = ws[addr] as XLSX.CellObject | undefined;
    if (cell) {
      cell.t = 's';
      cell.z = '@';
    }
  }
  XLSX.utils.book_append_sheet(wb, ws, EMPLOYEE_IMPORT_SHEET_NAME);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function assertSafeXlsxArchive(buffer: Buffer): void {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  const invalid = () =>
    throwEmployeeError(
      HttpStatus.BAD_REQUEST,
      'IMPORT_SCHEMA_INVALID',
      'Arquivo XLSX inválido ou acima dos limites de segurança.',
    );
  if (end < 0) return invalid();
  const entries = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16),
    total = 0;
  if (entries > 2048) return invalid();
  for (let i = 0; i < entries; i++) {
    if (
      offset + 46 > buffer.length ||
      buffer.readUInt32LE(offset) !== 0x02014b50
    )
      return invalid();
    const size = buffer.readUInt32LE(offset + 24),
      len = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + len);
    total += size;
    if (
      total > 32 * 1024 * 1024 ||
      buffer.readUInt16LE(offset + 8) & 1 ||
      /vbaProject|externalLinks/i.test(name)
    )
      return invalid();
    offset +=
      46 +
      len +
      buffer.readUInt16LE(offset + 30) +
      buffer.readUInt16LE(offset + 32);
  }
}

// Only a stored text value or an explicit zero mask can recover leading zeros.
function readRegistrationCell(cell: XLSX.CellObject | undefined): unknown {
  if (!cell) return null;
  if (cell.t !== 'n') return cell.v;
  if (typeof cell.v !== 'number' || !Number.isSafeInteger(cell.v) || cell.v < 0)
    return '[MATRÍCULA NUMÉRICA AMBÍGUA: use texto; precisão ou formato inválido]';
  if (typeof cell.z === 'string' && /^0{1,40}$/.test(cell.z))
    return ssf.format(cell.z, cell.v);
  // General numeric cells cannot tell whether Excel discarded original leading zeros.
  return '[MATRÍCULA NUMÉRICA AMBÍGUA: confirme o identificador e salve a célula como texto]';
}

function normalizeOfficialRecord(
  rowNumber: number,
  raw: Record<string, unknown>,
  date1904: boolean,
): ParsedEmployeeImportRow {
  const text = (key: string) =>
    cellToString(raw[key]).trim().replace(/\s+/g, ' ');
  const date = (key: string) => {
    const val = raw[key];
    if (val instanceof Date) return parseCellDateValue(val, key);
    if (typeof val === 'number')
      return parseCellDateValue(val + (date1904 ? 1462 : 0), key);
    const str = text(key);
    const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(str);
    return parseCellDateValue(br ? `${br[3]}-${br[2]}-${br[1]}` : str, key);
  };
  let result = normalizeRecord(rowNumber, {
    nome_completo: text('nome'),
    email: text('e-mail institucional'),
    matricula_funcional: text('matr'),
    funcao: text('emprego'),
  });
  result = {
    ...result,
    sourceModel: 'FATEC',
    contractType: text('contrato').toUpperCase(),
    validityPending: false,
  };
  try {
    if (result.rowErrorCode)
      throw new Error(result.rowErrorMessage ?? 'Linha inválida.');
    if (!/^\d{1,40}$/.test(result.registrationNumber ?? ''))
      throw new Error(
        'Matrícula funcional obrigatória: informe de 1 a 40 dígitos como texto, preservando zeros à esquerda.',
      );
    if (!result.name || result.name.length > 160)
      throw new Error('Nome obrigatório, com no máximo 160 caracteres.');
    if (!result.assignmentTitle || result.assignmentTitle.length > 120)
      throw new Error('Emprego obrigatório, com no máximo 120 caracteres.');
    if (
      !result.email ||
      result.email.length > 254 ||
      !isEmail(result.email) ||
      !/^[^\s@]+@cps\.sp\.gov\.br$/.test(result.email)
    )
      throw new Error(
        'E-mail institucional inválido. Utilize o domínio cps.sp.gov.br.',
      );
    if (!['INDETERMINADO', 'DETERMINADO'].includes(result.contractType ?? ''))
      throw new Error(
        'Contrato inválido. Utilize INDETERMINADO ou DETERMINADO.',
      );
    result.admissionDate = date('admissão');
    if (!result.admissionDate) throw new Error('Data de admissão obrigatória.');
    result.startsOn = result.admissionDate;
    const until = text('validade máxima');
    result.validityPending =
      until.toLocaleLowerCase('pt-BR') === 'pendente prorrogação';
    if (result.contractType === 'INDETERMINADO' && until)
      throw new Error('Validade incompatível com contrato indeterminado.');
    if (result.contractType === 'DETERMINADO' && !until)
      throw new Error(
        'Contrato determinado exige data de validade ou pendente prorrogação.',
      );
    result.validUntil = result.validityPending ? null : date('validade máxima');
    assertValidDateRange(
      parseIsoDateOnly(result.admissionDate, 'Admissão'),
      result.validUntil
        ? parseIsoDateOnly(result.validUntil, 'Validade máxima')
        : null,
    );
    result.active = true;
  } catch (err) {
    result.rowErrorCode = 'INVALID_OFFICIAL_ROW';
    result.rowErrorMessage =
      err instanceof Error ? err.message : 'Linha inválida.';
  }
  return result;
}
