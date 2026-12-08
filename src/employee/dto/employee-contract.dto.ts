import {
  IsInt,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  IsIn,
} from 'class-validator';
export class EmployeeContractDecisionDto {
  @IsUUID() requestId: string;
  @IsInt() @Min(1) expectedVersion: number;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) expectedValidUntil: string;
  @IsIn(['RENEW', 'END']) action: 'RENEW' | 'END';
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}
