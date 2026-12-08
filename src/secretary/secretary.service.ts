import {
  readStudentImportFile,
  studentImportDto,
} from './student-import.parser';
import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';

import { StudentService } from '../student/student.service';
import { PrismaService } from 'src/database/prisma.service';
import { CreateSecretaryDTO } from './dto/create-secretary.dto';
import { SecretaryMapper } from './mapper/secretary.mapper';
import { SecretaryRepository } from './repository/secretary.repository';
import { SecretaryEntity } from './entities/secretary.entity';
import { HashContentService } from '../../src/utils/hashContentService';
import { UpdateSecretaryDto } from './dto/update-secretary.dto';
import { MailService } from '../mail/mail.service';

@Injectable()
export class SecretaryService {
  constructor(
    private readonly mapper: SecretaryMapper,
    private readonly repository: SecretaryRepository,
    private readonly hashService: HashContentService,
    private readonly prisma: PrismaService,
    private readonly studentService: StudentService,
    private readonly mailService: MailService,
  ) {}

  async updateDueDate(id: number): Promise<void> {
    const newDueDate = new Date();
    newDueDate.setFullYear(newDueDate.getFullYear() + 1);

    await this.repository.updateDueDate(id, newDueDate);
  }

  async updateSecretaryFromDto(id: number, dto: UpdateSecretaryDto) {
    const existing = await this.repository.findById(id);

    if (!existing) {
      throw new NotFoundException('Secretaria não encontrada');
    }

    if (dto.email) {
      const normalizedEmail = dto.email.toLowerCase().trim();
      if (!normalizedEmail.endsWith('@cps.sp.gov.br')) {
        throw new BadRequestException(
          'Apenas e-mails com domínio @cps.sp.gov.br são permitidos.',
        );
      }
      if (normalizedEmail !== existing.email.toLowerCase().trim()) {
        const emailInUse = await this.repository.findByEmail(normalizedEmail);
        if (emailInUse && emailInUse.id !== id) {
          throw new BadRequestException('E-mail já cadastrado.');
        }
      }
      dto.email = normalizedEmail;
    }

    const updated = {
      ...existing,
      ...dto,
      id,
      birthDate: dto.birthDate ? new Date(dto.birthDate) : existing.birthDate,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : existing.dueDate,
    };

    await this.repository.update(updated);

    if (dto.password) {
      const hashed = await this.hashService.hashContent(dto.password);
      await this.repository.updatePassword(id, hashed);
    }

    return { message: 'Secretaria atualizada com sucesso' };
  }

  async getSecretary(): Promise<SecretaryEntity[]> {
    return await this.repository.findAll();
  }

  async getSecretaryById(id: number): Promise<SecretaryEntity> {
    const result = await this.repository.findById(id);

    if (!result) {
      throw new NotFoundException('Secretaria não encontrada');
    }

    return result;
  }

  async getSecretaryByEmail(email: string): Promise<SecretaryEntity> {
    const result = await this.repository.findByEmail(email);

    if (!result) {
      throw new NotFoundException(
        `Secretaria com email '${email}' não encontrada`,
      );
    }

    return result;
  }

  async createSecretary(secretary: CreateSecretaryDTO) {
    if (!secretary.email.endsWith('@cps.sp.gov.br')) {
      throw new BadRequestException(
        'Apenas e-mails com domínio @cps.sp.gov.br são permitidos.',
      );
    }

    const existing = await this.repository.findByEmail(secretary.email);

    if (existing) {
      throw new BadRequestException('E-mail já cadastrado.');
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await this.prisma.verificationCode.updateMany({
      where: {
        email: secretary.email,
        used: false,
      },
      data: {
        used: true,
      },
    });

    await this.prisma.verificationCode.create({
      data: {
        email: secretary.email,
        code,
        expiresAt,
      },
    });

    await this.mailService.sendVerificationCode(secretary.email, code);

    return {
      message: 'Código de verificação enviado para o e-mail.',
    };
  }

  async confirmSecretary(
    email: string,
    code: string,
    secretary: CreateSecretaryDTO,
  ) {
    if (!email || !code || !secretary) {
      throw new BadRequestException('Dados incompletos para confirmação');
    }

    const normalizedEmail = email.toLowerCase().trim();
    if (!normalizedEmail.endsWith('@cps.sp.gov.br')) {
      throw new BadRequestException(
        'Apenas e-mails com domínio @cps.sp.gov.br são permitidos.',
      );
    }

    if (
      secretary.email &&
      secretary.email.toLowerCase().trim() !== normalizedEmail
    ) {
      throw new BadRequestException(
        'E-mail fornecido diverge do e-mail verificado.',
      );
    }

    secretary.email = normalizedEmail;

    const existing = await this.repository.findByEmail(normalizedEmail);
    if (existing) {
      throw new BadRequestException('E-mail já cadastrado.');
    }

    const verification = await this.prisma.verificationCode.findFirst({
      where: {
        email: normalizedEmail,
        code,
        used: false,
        expiresAt: {
          gt: new Date(),
        },
      },
    });

    if (!verification) {
      throw new BadRequestException('Código inválido ou expirado.');
    }

    await this.prisma.verificationCode.update({
      where: {
        id: verification.id,
      },
      data: {
        used: true,
      },
    });

    try {
      const birthDate = new Date(secretary.birthDate);

      const passwordToHash = secretary.password
        ? secretary.password
        : this.generateInitialPassword(birthDate);

      const hashedPassword = await this.hashService.hashContent(passwordToHash);

      const entity = this.mapper.toEntity({
        ...secretary,
        birthDate,
        password: hashedPassword,
        lastLogin: null,
      });

      console.log(`Secretaria criada: ${entity.email}`);

      return await this.repository.create(entity);
    } catch (error) {
      throw new InternalServerErrorException(
        `Erro ao criar secretaria: ${error instanceof Error ? error.message : 'Erro desconhecido'}`,
      );
    }
  }

  async updateSecretary(secretary: SecretaryEntity) {
    const result = await this.repository.findById(secretary.id);

    if (!result) {
      throw new NotFoundException('Secretaria não encontrada');
    }

    return await this.repository.update(secretary);
  }

  async deleteSecretary(id: number): Promise<void> {
    const result = await this.repository.findById(id);

    if (!result) {
      throw new NotFoundException('Secretaria não encontrada');
    }

    return await this.repository.delete(id);
  }

  async updateLastLogin(id: number) {
    return await this.repository.updateLastLogin(id);
  }

  async updateSecretaryPassword(id: number, newPassword: string) {
    return await this.repository.updatePassword(id, newPassword);
  }

  private generateInitialPassword(birthDate: Date): string {
    const day = String(birthDate.getUTCDate()).padStart(2, '0');

    const month = String(birthDate.getUTCMonth() + 1).padStart(2, '0');

    const year = String(birthDate.getUTCFullYear());

    return `${day}${month}${year}`;
  }

  // NOVO PROCESSAMENTO XLSX
  private async processLegacyStudents(buffer: Buffer, name: string) {
    const rows = await readStudentImportFile(buffer, name);
    const result = {
      total: rows.length,
      sucesso: 0,
      erros: [] as { linha: number; ra: string; erro: string }[],
    };
    for (const row of rows)
      try {
        if (row.error) throw new Error(row.error);
        await this.studentService.createStudent(studentImportDto(row.input));
        result.sucesso++;
      } catch (e) {
        result.erros.push({
          linha: row.rowNumber,
          ra: row.input.ra || 'N/A',
          erro: e instanceof Error ? e.message : 'Erro ao cadastrar aluno.',
        });
      }
    return result;
  }
  processarAlunosXLSX(buffer: Buffer) {
    return this.processLegacyStudents(
      buffer,
      buffer[0] === 0xd0 && buffer[1] === 0xcf ? 'arquivo.xls' : 'arquivo.xlsx',
    );
  }
  processarAlunosCSV(buffer: Buffer) {
    return this.processLegacyStudents(buffer, 'arquivo.csv');
  }
  processarAlunosTXT(buffer: Buffer) {
    return this.processLegacyStudents(buffer, 'arquivo.txt');
  }
  processarAlunosPDF(buffer: Buffer) {
    return this.processLegacyStudents(buffer, 'arquivo.pdf');
  }
}
