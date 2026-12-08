import { contractDays, isDatedContract } from '../employee-contract.dates';
import { latestPhotoAttempt } from '../employee-photo-status';
import { Injectable } from '@nestjs/common';
import type {
  EmployeeAssignmentView,
  EmployeeCredentialSummary,
  EmployeeListItemView,
  EmployeePhotoSummary,
  EmployeeProfileView,
} from '../../contracts/v1-employees.types';
import {
  dbDateToIsoDate,
  EmployeeEligibilityService,
} from '../employee-eligibility.service';
import type {
  EmployeeAssignmentEntity,
  EmployeeEntity,
  EmployeePhotoSummaryEntity,
  EmployeePhotoAudit,
} from '../entities/employee.entity';

@Injectable()
export class EmployeeMapper {
  constructor(private readonly eligibility: EmployeeEligibilityService) {}

  contractStatus(
    employee: EmployeeEntity,
    now = new Date(),
  ):
    | 'CURRENT'
    | 'DUE_SOON'
    | 'EXPIRED'
    | 'ENDED'
    | 'REVIEW_REQUIRED'
    | 'PENDING_EXTENSION'
    | null {
    if (employee.archivedAt || employee.accountStatus === 'ARCHIVED')
      return employee.archiveReason === 'CONTRACT_NOT_RENEWED' ? 'ENDED' : null;
    const assignments = employee.assignments ?? [];
    const days = assignments
      .filter(isDatedContract)
      .map((a) => contractDays(a.validUntil!.toISOString().slice(0, 10), now));
    if (days.some((d) => d < 0)) return 'EXPIRED';
    if (
      assignments.some(
        (a) => a.active && !a.archivedAt && a.contractReviewPending,
      )
    )
      return 'REVIEW_REQUIRED';
    if (days.some((d) => d <= 3)) return 'DUE_SOON';
    if (assignments.some((a) => a.active && !a.archivedAt && a.validityPending))
      return 'PENDING_EXTENSION';
    return assignments.some(
      (a) => this.eligibility.getAssignmentEffectiveStatus(a, now) === 'ACTIVE',
    )
      ? 'CURRENT'
      : null;
  }

  getDisplayName(
    employee: Pick<EmployeeEntity, 'name' | 'socialName'>,
  ): string {
    const social = employee.socialName?.trim();
    return social && social.length > 0 ? social : employee.name;
  }

  toAssignmentView(
    assignment: EmployeeAssignmentEntity,
    now: Date = new Date(),
  ): EmployeeAssignmentView {
    return {
      id: assignment.id,
      title: assignment.title,
      contractType: assignment.contractType ?? null,
      validityPending: assignment.validityPending ?? false,
      contractReviewPending: assignment.contractReviewPending ?? false,
      startsOn: dbDateToIsoDate(assignment.startsOn),
      validUntil: dbDateToIsoDate(assignment.validUntil),
      active: assignment.active,
      effectiveStatus: this.eligibility.getAssignmentEffectiveStatus(
        assignment,
        now,
      ),
      endedAt: assignment.endedAt ? assignment.endedAt.toISOString() : null,
      archivedAt: assignment.archivedAt
        ? assignment.archivedAt.toISOString()
        : null,
    };
  }

  toPhotoSummary(
    photos: EmployeePhotoSummaryEntity[],
    audits?: EmployeePhotoAudit[],
  ): EmployeePhotoSummary {
    const approved = photos.find(
      (p) =>
        p.currentApproved &&
        p.processingState === 'READY' &&
        p.reviewStatus === 'APPROVED',
    );
    const pending = photos.find(
      (p) => p.currentPending && p.processingState === 'READY',
    );
    const latestRejected =
      !approved && !pending
        ? photos.find(
            (p) =>
              p.reviewStatus === 'REJECTED' && p.processingState === 'READY',
          )
        : undefined;

    return {
      latestAttempt: latestPhotoAttempt(audits),
      approvedPhotoId: approved?.id ?? null,
      pendingPhotoId: pending?.id ?? null,
      reviewStatus: pending
        ? 'PENDING'
        : approved
          ? 'APPROVED'
          : latestRejected ||
              latestPhotoAttempt(audits)?.reviewStatus === 'REJECTED'
            ? 'REJECTED'
            : null,
      reviewReason:
        pending?.reviewReason ??
        latestRejected?.reviewReason ??
        latestPhotoAttempt(audits)?.reviewReason ??
        null,
    };
  }

  toCredentialSummary(
    employee: EmployeeEntity,
    now: Date = new Date(),
  ): EmployeeCredentialSummary {
    const evaluation = this.eligibility.evaluate(
      employee,
      employee.assignments ?? [],
      employee.photos ?? [],
      now,
    );
    return {
      valid: evaluation.valid,
      validityKind: evaluation.validityKind,
      validUntil: evaluation.validUntil,
      reasonCode: evaluation.reasonCode,
      checkedAt: evaluation.checkedAt,
    };
  }

  toProfileView(
    employee: EmployeeEntity,
    options?: { includeRg?: boolean; now?: Date },
  ): EmployeeProfileView {
    const now = options?.now ?? new Date();
    const assignments = employee.assignments ?? [];
    const photos = employee.photos ?? [];

    return {
      id: employee.id,
      accountId: employee.accountId,
      profileType: 'EMPLOYEE',
      name: employee.name,
      socialName: employee.socialName ?? null,
      displayName: this.getDisplayName(employee),
      email: employee.email,
      registrationNumber: employee.registrationNumber ?? null,
      rg: options?.includeRg ? (employee.rg ?? null) : null,
      admissionDate: dbDateToIsoDate(employee.admissionDate) as string,
      accountStatus: employee.accountStatus,
      contractStatus: this.contractStatus(employee, now),
      version: employee.version,
      assignments: assignments.map((a) => this.toAssignmentView(a, now)),
      credential: this.toCredentialSummary(employee, now),
      photo: this.toPhotoSummary(photos, employee.audits),
    };
  }

  toListItemView(
    employee: EmployeeEntity,
    now: Date = new Date(),
  ): EmployeeListItemView {
    const assignments = employee.assignments ?? [];
    const photos = employee.photos ?? [];
    const evaluation = this.eligibility.evaluate(
      employee,
      assignments,
      photos,
      now,
    );

    return {
      id: employee.id,
      accountId: employee.accountId,
      name: employee.name,
      socialName: employee.socialName ?? null,
      displayName: this.getDisplayName(employee),
      email: employee.email,
      registrationNumber: employee.registrationNumber ?? null,
      admissionDate: dbDateToIsoDate(employee.admissionDate) as string,
      accountStatus: employee.accountStatus,
      contractStatus: this.contractStatus(employee, now),
      version: employee.version,
      activeAssignmentsCount: evaluation.activeAssignments.length,
      assignmentTitles: evaluation.activeAssignments.map((a) => a.title),
      credential: {
        valid: evaluation.valid,
        validityKind: evaluation.validityKind,
        validUntil: evaluation.validUntil,
        reasonCode: evaluation.reasonCode,
        checkedAt: evaluation.checkedAt,
      },
      photo: this.toPhotoSummary(photos, employee.audits),
      archivedAt: employee.archivedAt
        ? employee.archivedAt.toISOString()
        : null,
    };
  }
}
