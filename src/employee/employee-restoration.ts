import type { Prisma } from '@prisma/client';
import type { EmployeeEntity } from './entities/employee.entity';
export async function restorationContext(
  db: Prisma.TransactionClient,
  employee: EmployeeEntity,
) {
  const base = {
    employeeId: employee.id,
    expectedVersion: employee.version,
    requiresContractReview: employee.archiveReason === 'CONTRACT_NOT_RENEWED',
    canRestore: true,
    blockReason: null as string | null,
    assignment: null as {
      id: string;
      decisionId: string;
      title: string;
      validUntil: string;
    } | null,
  };
  if (!employee.archivedAt && employee.accountStatus !== 'ARCHIVED')
    return {
      ...base,
      canRestore: false,
      blockReason: 'O cadastro já está restaurado.',
    };
  if (!base.requiresContractReview) return base;
  const decisions = await db.employeeContractDecision.findMany({
    where: { employeeId: employee.id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const result = (value: Prisma.JsonValue) =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const ordered = decisions.sort(
    (a, b) =>
      Number(result(b.result).version ?? 0) -
      Number(result(a.result).version ?? 0),
  );
  const closed = ordered.find(
    (d) => d.action === 'END' && result(d.result).archived === true,
  );
  const assignment =
    closed && employee.assignments?.find((a) => a.id === closed.assignmentId);
  const latest =
    closed && ordered.find((d) => d.assignmentId === closed.assignmentId);
  if (
    !closed ||
    !assignment ||
    latest?.id !== closed.id ||
    assignment.active ||
    !assignment.endedAt ||
    assignment.archivedAt ||
    assignment.validityPending ||
    assignment.contractType === 'INDETERMINADO' ||
    !assignment.validUntil ||
    assignment.validUntil.toISOString().slice(0, 10) !==
      closed.previousValidUntil.toISOString().slice(0, 10)
  )
    return {
      ...base,
      canRestore: false,
      blockReason:
        'O vínculo da última não renovação está ausente ou foi alterado. Confira o histórico e regularize o cadastro com a Secretaria antes de restaurar.',
    };
  return {
    ...base,
    assignment: {
      id: assignment.id,
      decisionId: closed.id,
      title: assignment.title,
      validUntil: assignment.validUntil.toISOString().slice(0, 10),
    },
  };
}
