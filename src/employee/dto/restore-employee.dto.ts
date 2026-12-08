import { IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { EmployeeReasonMutationDto } from './employee-mutation.dto';
export class RestoreEmployeeDto extends EmployeeReasonMutationDto {
  @IsOptional() @IsUUID() reopenAssignmentId?: string;
  @IsOptional() @IsUUID() reopenDecisionId?: string;
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  expectedValidUntil?: string;
}
