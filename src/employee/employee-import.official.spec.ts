import * as XLSX from 'xlsx';
import {
  parseEmployeeImportFile,
  OFFICIAL_EMPLOYEE_IMPORT_SHEET,
} from './employee-import.parser';
const headers = [
  'Matr',
  'Nome',
  'Contrato',
  'Emprego',
  'Admissão',
  'Validade máxima',
  'e-mail institucional',
];
const sample = [
  '01234',
  'Pessoa de Teste',
  'INDETERMINADO',
  'Professor de Ensino Superior',
  '2023-08-01',
  '',
  'codex.import@cps.sp.gov.br',
];
function parse(
  data: unknown[][],
  change?: (sheet: XLSX.WorkSheet, book: XLSX.WorkBook) => void,
) {
  const book = XLSX.utils.book_new(),
    sheet = XLSX.utils.aoa_to_sheet(data);
  change?.(sheet, book);
  XLSX.utils.book_append_sheet(book, sheet, OFFICIAL_EMPLOYEE_IMPORT_SHEET);
  return parseEmployeeImportFile({
    buffer: XLSX.write(book, {
      type: 'buffer',
      bookType: book.vbaraw ? 'xlsm' : 'xlsx',
    }) as Buffer,
    originalName: 'ficticia.xlsx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
describe('Modelo oficial Fatec, sem dados reais', () => {
  it('preserva os três contratos/validades, cargo e início pela admissão', () => {
    const result = parse([
      headers,
      sample,
      [
        '23456',
        'Pessoa Dois',
        'DETERMINADO',
        'Outro cargo',
        45139,
        46600,
        'codex.import.2@cps.sp.gov.br',
      ],
      [
        '34567',
        'Pessoa Três',
        'DETERMINADO',
        'Professor de Ensino Superior',
        '01/08/2023',
        'pendente prorrogação',
        'codex.import.3@cps.sp.gov.br',
      ],
    ]);
    expect(result.map((r) => r.rowErrorCode)).toEqual([null, null, null]);
    expect(result[0]).toMatchObject({
      registrationNumber: '01234',
      contractType: 'INDETERMINADO',
      validUntil: null,
      validityPending: false,
      startsOn: '2023-08-01',
      assignmentTitle: 'Professor de Ensino Superior',
    });
    expect(result[1].validUntil).not.toBeNull();
    expect(result[2]).toMatchObject({
      contractType: 'DETERMINADO',
      validityPending: true,
      validUntil: null,
      admissionDate: '2023-08-01',
    });
  });
  it.each([
    [0, 1234],
    [1, ''],
    [1, 'x'.repeat(161)],
    [2, 'TEMPORARIO'],
    [4, '31/02/2026'],
    [4, 60],
    [4, ''],
    [6, 'pessoa@gmail.com'],
    [6, 'invalido'],
  ])('sinaliza coluna %s inválida sem inventar substituto', (column, value) => {
    const row: unknown[] = [...sample];
    row[column] = value;
    expect(parse([headers, row])[0].rowErrorCode).not.toBeNull();
  });
  it('recupera somente zeros efetivamente representados no formato numérico', () => {
    const row: unknown[] = [...sample];
    row[0] = 1234;
    expect(
      parse([headers, row], (sheet) => {
        (sheet.A2 as XLSX.CellObject).z = '00000';
      })[0],
    ).toMatchObject({ registrationNumber: '01234', rowErrorCode: null });
  });
  it('sinaliza célula numérica sem máscara e rejeita frações', () => {
    const row: unknown[] = [...sample];
    row[0] = 12345;
    expect(parse([headers, row])[0].rowErrorMessage).toMatch(/AMBÍGUA/);
    row[0] = 1234.5;
    expect(parse([headers, row])[0].rowErrorCode).not.toBeNull();
    expect(
      parse([headers, row], (sheet) => {
        (sheet.A2 as XLSX.CellObject).z = '00000';
      })[0].rowErrorCode,
    ).not.toBeNull();
  });
  it.each(['123', '1234', '12345', '123456', '0012345'])(
    'preserva matrícula textual %s sem completar ou converter',
    (reg) => {
      const r = [...sample];
      r[0] = reg;
      expect(parse([headers, r])[0]).toMatchObject({
        registrationNumber: reg,
        rowErrorCode: null,
      });
    },
  );
  it.each(['', 'a123', '1'.repeat(41)])(
    'rejeita matrícula inválida %s',
    (reg) => {
      const r = [...sample];
      r[0] = reg;
      expect(parse([headers, r])[0].rowErrorCode).not.toBeNull();
    },
  );
  it('recupera máscara de sete dígitos efetivamente salva', () => {
    const r: unknown[] = [...sample];
    r[0] = 12345;
    expect(
      parse([headers, r], (sheet) => {
        (sheet.A2 as XLSX.CellObject).z = '0000000';
      })[0],
    ).toMatchObject({ registrationNumber: '0012345', rowErrorCode: null });
  });
  it('normaliza apenas espaços e e-mail, sem renomear o cargo', () => {
    const row = [...sample];
    row[1] = '  Pessoa   de Teste ';
    row[3] = '  Cargo   Especial ';
    row[6] = ' CODEX.IMPORT@CPS.SP.GOV.BR ';
    expect(parse([headers, row])[0]).toMatchObject({
      name: 'Pessoa de Teste',
      assignmentTitle: 'Cargo Especial',
      email: 'codex.import@cps.sp.gov.br',
    });
  });
  it.each([
    ['INDETERMINADO', '2028-01-01'],
    ['INDETERMINADO', 'pendente prorrogação'],
    ['DETERMINADO', ''],
    ['DETERMINADO', '2020-01-01'],
  ])('rejeita validade incompatível %s/%s', (contract, until) => {
    const row = [...sample];
    row[2] = contract;
    row[5] = until;
    expect(parse([headers, row])[0].rowErrorCode).not.toBeNull();
  });
  it('interpreta época 1904 sem deslocamento civil', () => {
    const row: unknown[] = [...sample];
    row[4] = 43677;
    expect(
      parse([headers, row], (_, book) => {
        book.Workbook = { WBProps: { date1904: true } };
      })[0].admissionDate,
    ).toBe('2023-08-01');
  });
  it.each(['America/Sao_Paulo', 'Asia/Tokyo'])(
    'usa o serial original de datas formatadas no fuso %s',
    (timezone) => {
      const previous = process.env.TZ;
      try {
        process.env.TZ = timezone;
        const row: unknown[] = [...sample];
        row[2] = 'DETERMINADO';
        row[4] = 45139;
        row[5] = 46600;
        const result = parse([headers, row], (sheet) => {
          (sheet.E2 as XLSX.CellObject).z = 'm/d/yy';
          (sheet.F2 as XLSX.CellObject).z = 'dd/mm/yyyy';
        });
        expect(result[0]).toMatchObject({
          rowErrorCode: null,
          admissionDate: '2023-08-01',
          startsOn: '2023-08-01',
          validUntil: '2027-08-01',
        });
      } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      }
    },
  );
  it('ignora células vazias apenas formatadas', () => {
    expect(
      parse([headers, sample], (sheet) => {
        sheet.Z828 = { t: 'z', z: 'General' };
        sheet['!ref'] = 'A1:Z828';
      }),
    ).toHaveLength(1);
  });
  it('não descarta valores em colunas sem cabeçalho', () => {
    expect(parse([headers, [...sample, 'dado extra']])[0].rowErrorCode).toBe(
      'UNMAPPED_COLUMN',
    );
  });
  it('rejeita cabeçalho ausente, duplicado, fórmulas, macros e arquivo vazio', () => {
    expect(() => parse([headers.slice(1), sample.slice(1)])).toThrow();
    expect(() => parse([[...headers.slice(0, 6), 'Nome'], sample])).toThrow();
    expect(() =>
      parse([headers, sample], (s) => {
        s.A2 = { t: 'n', f: '1+2', v: 3 };
      }),
    ).toThrow();
    expect(() =>
      parse([headers, sample], (_, b) => {
        b.vbaraw = Buffer.from('synthetic macro');
      }),
    ).toThrow();
    expect(() => parse([headers])).toThrow();
  });
});
