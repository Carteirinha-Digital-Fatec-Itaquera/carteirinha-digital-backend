import { formatSaoPauloDate } from './employee-eligibility.service';
export function addContractYear(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(year + 1, month, 0)).getUTCDate();
  return [
    year + 1,
    String(month).padStart(2, '0'),
    String(Math.min(day, last)).padStart(2, '0'),
  ].join('-');
}
export function contractDays(iso: string, now = new Date()): number {
  return Math.round(
    (Date.parse(iso + 'T00:00:00Z') -
      Date.parse(formatSaoPauloDate(now) + 'T00:00:00Z')) /
      86400000,
  );
}
export function isDatedContract(a: {
  contractType?: string | null;
  validUntil: Date | null;
  validityPending?: boolean;
  active: boolean;
  archivedAt: Date | null;
}) {
  return (
    a.active &&
    !a.archivedAt &&
    !a.validityPending &&
    !!a.validUntil &&
    (a.contractType === 'DETERMINADO' || a.contractType == null)
  );
}
