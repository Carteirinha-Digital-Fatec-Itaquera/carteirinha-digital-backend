import { StudentImportController } from './student-import.controller';
import { StudentImportService } from './student-import.service';
import { SecretaryActiveGuard } from '../project-credits/guards/secretary-active.guard';
import { Module } from '@nestjs/common';
import { SecretaryController } from './secretary.controller';
import { SecretaryService } from './secretary.service';
import { SecretaryMapper } from './mapper/secretary.mapper';
import { DatabaseModule } from '../../src/database/database.module';
import { PrismaService } from '../database/prisma.service';
import { SecretaryRepository } from './repository/secretary.repository';
import { PrismaSecretaryRepository } from './repository/prisma/prisma.secretary.repository';
import { UtilsModule } from '../../src/utils/utilsModule';
import { StudentService } from 'src/student/student.service';
import { StudentMapper } from 'src/student/mapper/student.mapper';
import { StudentRepository } from 'src/student/repository/student.repository';
import { PrismaStudentRepository } from 'src/student/repository/prisma/prisma.student.repository';
import { UploadModule } from '../upload/upload.module';
import { UploadService } from '../upload/upload.service';
import { MailModule } from '../mail/mail.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [UploadModule, DatabaseModule, UtilsModule, MailModule, AuthModule],
  controllers: [SecretaryController, StudentImportController],
  providers: [
    StudentImportService,
    SecretaryActiveGuard,
    UploadService,
    StudentService,
    StudentMapper,
    SecretaryService,
    SecretaryMapper,
    PrismaService,
    {
      provide: SecretaryRepository,
      useClass: PrismaSecretaryRepository,
    },
    {
      provide: StudentRepository,
      useClass: PrismaStudentRepository,
    },
  ],
})
export class SecretaryModule {}
