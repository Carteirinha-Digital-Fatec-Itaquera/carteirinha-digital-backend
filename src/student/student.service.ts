import { studentCreateData } from './repository/prisma/prisma.student.repository';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateStudentDTO } from './dto/create-student.dto';
import { StudentEntity } from './entities/student.entity';
import { StudentMapper } from './mapper/student.mapper';
import { StudentRepository } from './repository/student.repository';

import ValidarCpf from '../../src/utils/validadorCpf';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { HashContentService } from '../../src/utils/hashContentService';
import { UploadService } from '../upload/upload.service';

import { PrismaService } from '../database/prisma.service';

@Injectable()
export class StudentService {
  constructor(
    private readonly mapper: StudentMapper,
    private readonly repository: StudentRepository,
    private readonly hashService: HashContentService,
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
  ) {}

  async getStudents(query?: string): Promise<StudentEntity[]> {
    if (!query || query.trim() === '') {
      return (await this.repository.findAll()).map((student) => student);
    }

    return this.prisma.student.findMany({
      where: {
        OR: [
          { name: { contains: query, mode: 'insensitive' } },
          { email: { contains: query, mode: 'insensitive' } },
          { ra: { contains: query, mode: 'insensitive' } },
          { cpf: { contains: query, mode: 'insensitive' } },
          { course: { contains: query, mode: 'insensitive' } },
          { status: { contains: query, mode: 'insensitive' } },
        ],
      },
    });
  }

  async getStudentByRa(ra: string): Promise<StudentEntity> {
    const result = await this.repository.findByRa(ra);
    if (result == null) {
      throw new NotFoundException('Estudante não encontrado');
    }
    return result;
  }

  async findByTokenQrcode(qrcode: string): Promise<StudentEntity> {
    const result = await this.repository.findByTokenQrcode(qrcode);

    if (result == null) {
      throw new NotFoundException('Estudante não encontrado');
    }
    return result;
  }

  async getStudentByEmail(ra: string): Promise<StudentEntity> {
    const result = await this.repository.findByEmail(ra);
    if (result == null) {
      throw new NotFoundException('Estudante não encontrado');
    }
    return result;
  }

  async validarTokenQrcode(qrcode: string): Promise<StudentEntity> {
    const student = await this.repository.findByTokenQrcode(qrcode);

    if (!student) {
      throw new NotFoundException(`Estudante não encontrado`);
    }

    // if (student.status !== 'Ativo') {
    //   throw new BadRequestException('Aluno não está ativo');
    // }
    const statusFormatado = student.status?.trim().toLowerCase();

    if (statusFormatado !== 'ativo' && statusFormatado !== 'em curso') {
      throw new BadRequestException('Aluno não está ativo');
    }

    if (new Date() > new Date(student.dueDate)) {
      throw new BadRequestException('Carteirinha vencida');
    }

    return student;
  }

  async prepareImportedStudent(student: CreateStudentDTO) {
    const passwordHash = await this.hashService.hashContent(String(student.ra));
    const admissionStr = student.admission.toString().replace(/-/g, '');
    const admissionYear = parseInt(admissionStr.substring(0, 4));
    const semester =
      admissionStr.length === 5 ? parseInt(admissionStr.substring(4, 5)) : 1;
    const dueDate = new Date(admissionYear + 5, semester === 2 ? 6 : 0, 1)
      .toISOString()
      .split('T')[0];
    const entity = this.mapper.toEntity({
      ...student,
      dueDate,
      password: passwordHash,
      lastLogin: null,
    });
    entity.qrcode = randomUUID();
    return entity;
  }
  async createStudentInTransaction(
    student: CreateStudentDTO,
    tx: Prisma.TransactionClient,
  ) {
    const entity = await this.prepareImportedStudent(student);
    return tx.student.create({ data: studentCreateData(entity) });
  }
  async createStudent(student: CreateStudentDTO) {
    try {
      return await this.repository.create(
        await this.prepareImportedStudent(student),
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        throw new BadRequestException(
          'Já existe um registro com esses dados, verifique e-mail, RA ou CPF',
        );
      throw error;
    }
  }

  async updateStudents(student: Partial<StudentEntity> & { ra: string }) {
    const result = await this.repository.findByRa(student.ra);
    console.log('photo no result:', result?.photo);
    console.log('photo no student:', student.photo);

    if (result == null) {
      throw new NotFoundException('Estudante não encontrado');
    }

    const updated = { ...result, ...student };
    console.log('photo no updated:', updated.photo);

    if (student.photo === null || student.photo === undefined) {
      updated.photo = result.photo;
    }

    console.log('photo no updated após fix:', updated.photo);

    if (updated.cpf) ValidarCpf(updated.cpf);

    if (student.admission && student.admission !== result.admission) {
      const admissionYear = parseInt(
        updated.admission.toString().substring(0, 4),
      );
      const admissionSemester =
        updated.admission.toString().length === 5
          ? parseInt(updated.admission.toString().substring(4, 5))
          : 1;
      const admissionMonth = admissionSemester === 2 ? 7 : 1;
      updated.dueDate = new Date(admissionYear + 5, admissionMonth - 1, 1);
    }

    if (
      updated.status?.trim().toLowerCase() !== 'em curso' &&
      updated.status?.trim().toLowerCase() !== 'ativo'
    ) {
      updated.dueDate = new Date('2000-01-01');
    } else {
      const admissionYear = parseInt(
        updated.admission.toString().substring(0, 4),
      );
      const admissionSemester =
        updated.admission.toString().length === 5
          ? parseInt(updated.admission.toString().substring(4, 5))
          : 1;
      const admissionMonth = admissionSemester === 2 ? 7 : 1;
      updated.dueDate = new Date(admissionYear + 5, admissionMonth - 1, 1);
    }

    return await this.repository.update(updated);
  }

  async deleteStudent(ra: string) {
    const result = await this.repository.findByRa(ra);

    if (result == null) {
      throw new NotFoundException('Estudante não encontrado');
    }

    // Deleta foto do Cloudinary se existir
    if (result.photo) {
      await this.uploadService.deletePhoto(result.photo);
    }

    return await this.repository.delete(ra);
  }

  async updateLastLoginStudent(ra: string) {
    return await this.repository.updateLastLogin(ra);
  }

  async updateStudentPassword(ra: string, newPassword: string) {
    return await this.repository.updatePassword(ra, newPassword);
  }

  // private generateInitialPassword(birthDate: Date|any): string {
  //   const date = new Date(birthDate);
  //   const day = String(date.getUTCDate()).padStart(2, '0');
  //   const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  //   const year = String(date.getUTCFullYear());

  //   return `${day}${month}${year}`;
  // }

  // ========== NOVOS MÉTODOS DE FOTO ==========

  async requestPhotoApproval(ra: string, photoUrl: string) {
    return this.prisma.student.update({
      where: { ra },
      data: {
        photo: photoUrl,
        photoStatus: 'PENDING',
      },
    });
  }

  async getPhotoStatus(ra: string) {
    const student = await this.prisma.student.findUnique({
      where: { ra },
      select: {
        ra: true,
        name: true,
        photo: true,
        photoStatus: true,
        rejectionReason: true,
      },
    });

    if (!student) {
      throw new NotFoundException('Estudante não encontrado');
    }

    return student;
  }

  async getPendingPhotos() {
    return this.prisma.student.findMany({
      where: {
        photoStatus: 'PENDING',
        photo: { not: null },
      },
      select: {
        ra: true,
        name: true,
        photo: true,
        email: true,
      },
    });
  }

  async approvePhoto(
    ra: string,
    status: string,
    rejectionReason: string | null,
    secretaryId: string,
  ) {
    const student = await this.prisma.student.findUnique({ where: { ra } });

    if (!student) {
      throw new NotFoundException('Estudante não encontrado');
    }

    // Se reprovada, deleta do Cloudinary
    if (status !== 'APPROVED' && student.photo) {
      await this.uploadService.deletePhoto(student.photo);
    }

    return this.prisma.student.update({
      where: { ra },
      data: {
        photo: status === 'APPROVED' ? student.photo : null,
        photoStatus: status === 'APPROVED' ? 'APPROVED' : 'REJECTED',
        approvedBy: secretaryId,
        approvedAt: status === 'APPROVED' ? new Date() : null,
        rejectionReason: rejectionReason,
      },
    });
  }

  async removePhoto(ra: string) {
    const student = await this.prisma.student.findUnique({ where: { ra } });

    if (!student) {
      throw new NotFoundException('Estudante não encontrado');
    }

    // Deleta do Cloudinary
    if (student.photo) {
      await this.uploadService.deletePhoto(student.photo);
    }

    return this.prisma.student.update({
      where: { ra },
      data: {
        photo: null,
        photoStatus: 'PENDING',
        approvedAt: null,
        approvedBy: null,
        rejectionReason: null,
      },
    });
  }

  async getStudentLogs() {
    return this.prisma.studentLog.findMany({
      orderBy: { deletedAt: 'desc' },
    });
  }
}
