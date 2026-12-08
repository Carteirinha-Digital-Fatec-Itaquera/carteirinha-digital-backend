import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { SecretaryActiveGuard } from '../project-credits/guards/secretary-active.guard';
import {
  StudentImportService,
  STUDENT_IMPORT_MAX_BYTES,
} from './student-import.service';
class ConfirmStudentsDto {
  @IsUUID() requestId: string;
  @IsInt() @Min(1) revision: number;
  @IsString() @MaxLength(64) reviewDigest: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  selectedRowIds: string[];
}
@Controller('secretaria/importacoes-alunos')
@UseGuards(AuthGuard, SecretaryActiveGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class StudentImportController {
  constructor(private readonly service: StudentImportService) {}
  @Header('Cache-Control', 'no-store')
  @Post('analisar')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: STUDENT_IMPORT_MAX_BYTES } }),
  )
  analyze(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: { secretary: { id: number } },
  ) {
    return this.service.analyze(file, req.secretary.id);
  }
  @Header('Cache-Control', 'no-store')
  @Get(':id')
  status(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { secretary: { id: number } },
  ) {
    return this.service.status(id, req.secretary.id);
  }
  @Post(':id/confirmar') @HttpCode(202) confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmStudentsDto,
    @Req() req: { secretary: { id: number } },
  ) {
    return this.service.confirm(id, dto, req.secretary.id);
  }
  @Header('Cache-Control', 'no-store')
  @Get(':id/relatorio')
  async report(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { secretary: { id: number } },
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="resultado-importacao-alunos.csv"',
    );
    res.send(await this.service.report(id, req.secretary.id));
  }
}
