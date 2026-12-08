import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { EmployeeService } from './employee.service';
import { EmployeeContractDecisionDto } from './dto/employee-contract.dto';
import {
  addContractYear,
  contractDays,
  isDatedContract,
} from './employee-contract.dates';
import { formatSaoPauloDate } from './employee-eligibility.service';
import { hashPayload } from './employee.errors';

@Injectable()
export class EmployeeContractService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly employees: EmployeeService,
  ) {}
  async attention(now = new Date()) {
    const today = formatSaoPauloDate(now);
    const upper = new Date(Date.parse(today + 'T00:00:00Z') + 3 * 86400000);
    const employees = await this.prisma.employee.findMany({
      where: {
        archivedAt: null,
        accountStatus: { not: 'ARCHIVED' },
        assignments: {
          some: {
            active: true,
            archivedAt: null,
            validityPending: false,
            validUntil: { not: null },
            AND: [
              { OR: [{ contractType: null }, { contractType: 'DETERMINADO' }] },
              {
                OR: [
                  { validUntil: { lte: upper } },
                  { contractReviewPending: true },
                ],
              },
            ],
          },
        },
      },
      include: { assignments: true },
    });
    const items = employees
      .flatMap((e) =>
        e.assignments
          .filter(
            (a) =>
              isDatedContract(a) &&
              (a.validUntil! <= upper || a.contractReviewPending),
          )
          .map((a) => {
            const validUntil = a.validUntil!.toISOString().slice(0, 10),
              days = contractDays(validUntil, now),
              nextValidUntil = addContractYear(validUntil);
            return {
              employeeId: e.id,
              assignmentId: a.id,
              name: e.name,
              registrationNumber: e.registrationNumber,
              title: a.title,
              contractType: a.contractType ?? 'DETERMINADO',
              admissionDate: e.admissionDate.toISOString().slice(0, 10),
              startsOn: a.startsOn?.toISOString().slice(0, 10) ?? null,
              validUntil,
              days,
              status: days < 0 ? 'EXPIRED' : 'DUE_SOON',
              expectedVersion: e.version,
              nextValidUntil,
              contractReviewPending: a.contractReviewPending,
              canRenew: nextValidUntil >= today && days <= 3,
              renewalBlockReason:
                days > 3
                  ? 'O vencimento está fora da janela de renovação. Confira o vínculo na edição administrativa.'
                  : nextValidUntil < today
                    ? 'A prorrogação de um ano ainda terminaria no passado. Revise o vínculo em fluxo administrativo próprio.'
                    : null,
              otherOpenAssignments: e.assignments.filter(
                (other) =>
                  other.id !== a.id &&
                  other.active &&
                  !other.archivedAt &&
                  !other.endedAt,
              ).length,
            };
          }),
      )
      .sort(
        (a, b) =>
          a.validUntil.localeCompare(b.validUntil) ||
          a.name.localeCompare(b.name) ||
          a.assignmentId.localeCompare(b.assignmentId),
      );
    const expiredIds = new Set(
      items.filter((i) => i.days < 0).map((i) => i.employeeId),
    );
    return {
      checkedOn: today,
      totalEmployees: new Set(items.map((i) => i.employeeId)).size,
      expiredEmployees: new Set(
        items.filter((i) => i.days < 0).map((i) => i.employeeId),
      ).size,
      dueSoonEmployees: new Set(
        items
          .filter((i) => i.days >= 0 && !expiredIds.has(i.employeeId))
          .map((i) => i.employeeId),
      ).size,
      items,
    };
  }
  async decide(
    employeeId: string,
    assignmentId: string,
    dto: EmployeeContractDecisionDto,
    secretaryId: number,
  ) {
    if (dto.reason.trim().length < 3)
      throw new BadRequestException(
        'Informe um motivo com pelo menos três caracteres.',
      );
    const requestHash = hashPayload({
      assignmentId,
      requestId: dto.requestId,
      expectedVersion: dto.expectedVersion,
      expectedValidUntil: dto.expectedValidUntil,
      action: dto.action,
      reason: dto.reason.trim(),
    });
    return this.prisma.$transaction(async (tx) => {
      await this.employees.lockEmployeeRow(tx, employeeId);
      const previous = await tx.employeeContractDecision.findUnique({
        where: {
          employeeId_requestId: { employeeId, requestId: dto.requestId },
        },
      });
      if (previous) {
        if (
          previous.requestHash !== requestHash ||
          previous.secretaryId !== secretaryId
        )
          throw new ConflictException(
            'Chave de confirmação já utilizada em outra decisão.',
          );
        return previous.result;
      }
      const employee = await tx.employee.findUnique({
        where: { id: employeeId },
        include: { assignments: true },
      });
      if (!employee) throw new NotFoundException('Funcionário não encontrado.');
      if (employee.archivedAt || employee.accountStatus === 'ARCHIVED')
        throw new ConflictException(
          'Cadastro arquivado. A restauração exige ação administrativa própria.',
        );
      const a = employee.assignments.find((a) => a.id === assignmentId);
      if (!a || !isDatedContract(a) || a.endedAt)
        throw new ConflictException(
          'Vínculo sem vencimento confirmado, encerrado ou incompatível com esta decisão.',
        );
      if (
        employee.version !== dto.expectedVersion ||
        a.validUntil!.toISOString().slice(0, 10) !== dto.expectedValidUntil
      )
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message:
            'O cadastro ou vínculo mudou. Atualize os detalhes antes de confirmar.',
        });
      const today = formatSaoPauloDate(new Date());
      if (contractDays(dto.expectedValidUntil) > 3)
        throw new ConflictException('O vínculo não está na janela de decisão.');
      const next =
        dto.action === 'RENEW' ? addContractYear(dto.expectedValidUntil) : null;
      if (next && next < today)
        throw new BadRequestException(
          'A prorrogação ainda terminaria no passado. Revise o vínculo em fluxo administrativo próprio.',
        );
      const otherOpen = employee.assignments.some(
        (other) =>
          other.id !== a.id &&
          other.active &&
          !other.archivedAt &&
          !other.endedAt,
      );
      const archived = dto.action === 'END' && !otherOpen;
      await tx.employeeAssignment.update({
        where: { id: assignmentId },
        data: next
          ? {
              validUntil: new Date(next + 'T00:00:00Z'),
              contractReviewPending: false,
            }
          : {
              active: false,
              endedAt: new Date(),
              contractReviewPending: false,
            },
      });
      await tx.employee.update({
        where: { id: employeeId },
        data: {
          version: { increment: 1 },
          ...(archived
            ? {
                accountStatus: 'ARCHIVED',
                archivedAt: new Date(),
                archiveReason: 'CONTRACT_NOT_RENEWED',
                authVersion: { increment: 1 },
              }
            : {}),
        },
      });
      if (archived) {
        await tx.employeeOfflineSession.updateMany({
          where: { accountId: employee.accountId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.employeeAccessToken.updateMany({
          where: { employeeId, usedAt: null },
          data: { usedAt: new Date() },
        });
      }
      const result = {
        employeeId,
        assignmentId,
        action: dto.action,
        name: employee.name,
        previousValidUntil: dto.expectedValidUntil,
        validUntil: next,
        archived,
        version: employee.version + 1,
      };
      await tx.employeeAudit.create({
        data: {
          employeeId,
          actorRole: 'secretary',
          actorId: String(secretaryId),
          action:
            dto.action === 'RENEW'
              ? 'CONTRACT_RENEWED'
              : 'CONTRACT_NOT_RENEWED',
          requestId: dto.requestId,
          reason: dto.reason.trim(),
          changedFields: { ...result, accountArchived: archived },
        },
      });
      await tx.employeeContractDecision.create({
        data: {
          employeeId,
          assignmentId,
          requestId: dto.requestId,
          requestHash,
          secretaryId,
          action: dto.action,
          reason: dto.reason.trim(),
          previousValidUntil: a.validUntil!,
          nextValidUntil: next ? new Date(next + 'T00:00:00Z') : null,
          result: result,
        },
      });
      return result;
    });
  }
}
