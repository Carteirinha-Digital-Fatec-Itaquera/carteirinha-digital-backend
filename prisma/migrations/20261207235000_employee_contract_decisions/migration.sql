-- AlterTable
ALTER TABLE "Employee" ADD COLUMN     "archiveReason" TEXT;

-- CreateTable
CREATE TABLE "EmployeeContractDecision" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "secretaryId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "previousValidUntil" DATE NOT NULL,
    "nextValidUntil" DATE,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeContractDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EmployeeContractDecision_assignmentId_createdAt_idx" ON "EmployeeContractDecision"("assignmentId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeContractDecision_employeeId_requestId_key" ON "EmployeeContractDecision"("employeeId", "requestId");

-- AddForeignKey
ALTER TABLE "EmployeeContractDecision" ADD CONSTRAINT "EmployeeContractDecision_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeContractDecision" ADD CONSTRAINT "EmployeeContractDecision_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "EmployeeAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeContractDecision" ADD CONSTRAINT "EmployeeContractDecision_secretaryId_fkey" FOREIGN KEY ("secretaryId") REFERENCES "Secretary"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
