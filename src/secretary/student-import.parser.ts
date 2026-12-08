import { assertSafeXlsxArchive } from '../employee/employee-import.parser';
import { BadRequestException } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import * as XLSX from 'xlsx';
import { isEmail } from 'class-validator';
import type { CreateStudentDTO } from '../student/dto/create-student.dto';
// pdf-parse 1.x is CommonJS.
import pdfParse from 'pdf-parse';
function cellText(value: unknown): string {
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
    ? String(value)
    : '';
}
export function normalizeStudentStatus(status: string): string {
  const map: Record<string, string> = {
    ativo: 'Em curso',
    'em curso': 'Em curso',
    cursando: 'Em curso',
    matriculado: 'Em curso',
    trancado: 'Trancado',
    concluido: 'Concluído',
    concluído: 'Concluído',
    desistente: 'Desistente',
    evadido: 'Desistente',
    cancelado: 'Desistente',
  };

  return map[status?.trim().toLowerCase()] ?? status;
}

// Novo método auxiliar
export function parseStudentRow(row: Record<string, unknown>) {
  const ra = cellText(row['RA'] ?? row['ra'] ?? '').trim();

  const name = cellText(
    row['Aluno'] ?? row['nome'] ?? row['name'] ?? '',
  ).trim();

  const course = cellText(
    row['Curso'] ?? row['curso'] ?? row['course'] ?? '',
  ).trim();

  const period = cellText(
    row['Turno'] ?? row['turno'] ?? row['period'] ?? '',
  ).trim();

  const status = normalizeStudentStatus(
    cellText(row['Situação'] ?? row['Situacao'] ?? row['status'] ?? ''),
  );

  const ciclo = cellText(
    row['Ciclo'] ?? row['ciclo'] ?? row['admission'] ?? '',
  ).trim();

  const email = cellText(row['E-mail'] ?? row['email'] ?? '').trim();

  return {
    ra,
    name,
    course,
    period,
    status,
    admission: ciclo,
    email,
  };
}

export interface StudentImportInput {
  ra: string;
  name: string;
  course: string;
  period?: string;
  status: string;
  admission: string;
  email: string;
  cpf: string | null;
  birthDate: string | null;
}
export interface ParsedStudentRow {
  rowNumber: number;
  input: StudentImportInput;
  error: string | null;
}
export async function readStudentImportFile(
  buffer: Buffer,
  name: string,
  options: { maxRows?: number; safeArchive?: boolean } = {},
): Promise<ParsedStudentRow[]> {
  const ext = name.toLowerCase().split('.').at(-1);
  let records: Record<string, unknown>[] = [];
  if (ext === 'xlsx' || ext === 'xls') {
    if (options.safeArchive && buffer[0] === 0x50 && buffer[1] === 0x4b)
      assertSafeXlsxArchive(buffer);
    const book = XLSX.read(buffer, {
      type: 'buffer',
      sheetRows: options.maxRows ? options.maxRows + 2 : undefined,
    });
    const sheet = book.Sheets[book.SheetNames[0]];
    if (!sheet)
      throw new BadRequestException('Arquivo vazio ou formato inválido');
    if (
      options.maxRows &&
      sheet['!ref'] &&
      XLSX.utils.decode_range(sheet['!ref']).e.r > options.maxRows
    )
      throw new BadRequestException('Limite de 1.000 registros excedido.');
    records = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  } else if (ext === 'csv')
    records = parse(buffer, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  else if (ext === 'txt') {
    const lines = buffer
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim());
    const headers = (lines.shift() ?? '').split(';').map((h) => h.trim());
    records = lines.map((l) => {
      const cols = l.split(';').map((c) => c.trim());
      return Object.fromEntries(headers.map((h, i) => [h, cols[i] ?? '']));
    });
  } else if (ext === 'pdf') {
    let data: { text: string };
    try {
      data = await pdfParse(new Uint8Array(buffer));
    } catch {
      throw new BadRequestException(
        'Erro ao processar arquivo PDF. Verifique o modelo textual e a integridade do arquivo.',
      );
    }
    const lines = data.text
      .split('\n')
      .filter((l) => l.trim())
      .slice(1);
    return lines.map((l, i) => {
      const c = l.split(';').map((c) => c.trim());
      return normalizeRow(
        i + 2,
        {
          RA: c[0],
          Curso: c[1],
          status: c[2],
          Aluno: c[3],
          admission: c[4],
          email: c[5],
          cpf: c[6],
          birthDate: c[7],
        },
        c.length < 8
          ? 'Formato inválido. Esperado: ra;course;status;name;admission;email;cpf;birthDate'
          : null,
      );
    });
  } else
    throw new BadRequestException(
      'Formato não suportado. Use XLSX, XLS, CSV, TXT ou PDF.',
    );
  if (!records.length)
    throw new BadRequestException('Arquivo vazio ou formato inválido');
  return records.map((r, i) => normalizeRow(i + 2, r, null));
}
function normalizeRow(
  rowNumber: number,
  raw: Record<string, unknown>,
  error: string | null,
): ParsedStudentRow {
  const student = parseStudentRow(raw);
  const cpfRaw = raw.CPF ?? raw.cpf ?? null;
  const cpf = cpfRaw ? cellText(cpfRaw).trim() : null;
  const date = new Date(
    (raw.birthDate ?? raw.DataNascimento ?? '2000-01-01') as string,
  );
  if (!student.ra || !student.name || !student.email)
    error ??= 'Campos obrigatórios faltando: RA, Aluno, E-mail';
  if (Number.isNaN(date.getTime())) error ??= 'Data de nascimento inválida.';
  return {
    rowNumber,
    input: {
      ...student,
      cpf,
      birthDate: Number.isNaN(date.getTime()) ? null : date.toISOString(),
    },
    error,
  };
}
export function validateStudentImportInput(
  input: StudentImportInput,
): string | null {
  if (
    !input.ra ||
    input.ra.length > 40 ||
    [...input.ra].some((c) => c.charCodeAt(0) < 32)
  )
    return 'RA obrigatório e com no máximo 40 caracteres.';
  if (
    !input.name ||
    input.name.length > 160 ||
    !input.course ||
    input.course.length > 200 ||
    !input.status
  )
    return 'Nome, curso e situação acadêmica são obrigatórios e devem respeitar os limites.';
  if (!isEmail(input.email) || input.email.length > 254)
    return 'E-mail inválido.';
  if (
    !/^\d{4}(?:-?[12])?$/.test(input.admission) ||
    Number(input.admission.slice(0, 4)) < 1900 ||
    Number(input.admission.slice(0, 4)) > 2200
  )
    return 'Ingresso inválido. Use ano ou ano e semestre (ex.: 2026-1).';
  if (!input.birthDate) return 'Data de nascimento inválida.';
  return null;
}
export function studentImportDto(input: StudentImportInput): CreateStudentDTO {
  return {
    ...input,
    birthDate: input.birthDate ? new Date(input.birthDate) : null,
    password: '',
  };
}
