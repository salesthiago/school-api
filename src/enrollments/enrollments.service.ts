import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  Enrollment,
  EnrollmentDocument,
  EnrollmentSource,
  EnrollmentStatus,
} from './schemas/enrollment.schema';
import { ManualEnrollDto } from './dto/manual-enroll.dto';
import { ModulesService } from '../modules/modules.service';
import { CoursesService } from '../courses/courses.service';
import { OrdersService } from '../orders/orders.service';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';
import { Role } from '../common/enums/role.enum';
import { idEq } from '../common/utils/mongo-id.util';

@Injectable()
export class EnrollmentsService {
  constructor(
    @InjectModel(Enrollment.name)
    private enrollmentModel: Model<EnrollmentDocument>,
    private modulesService: ModulesService,
    private coursesService: CoursesService,
    private ordersService: OrdersService,
    private usersService: UsersService,
    private auditService: AuditService,
  ) {}

  /** moduleId ausente = acesso à trilha de aulas avulsas do curso, não a um módulo específico. */
  async canAccess(
    studentId: string,
    courseId: string,
    moduleId?: string,
  ): Promise<boolean> {
    const enrollment = await this.enrollmentModel.findOne({
      studentId,
      courseId,
      moduleId: moduleId ?? null,
      status: EnrollmentStatus.ACTIVE,
    });
    return !!enrollment;
  }

  async activateFromPayment(
    studentId: string,
    courseId: string,
    orderId: string,
    moduleId?: string,
  ) {
    return this.enrollmentModel.findOneAndUpdate(
      { studentId, courseId, moduleId: moduleId ?? null },
      {
        studentId,
        courseId,
        moduleId: moduleId ?? null,
        orderId,
        source: EnrollmentSource.PAYMENT,
        status: EnrollmentStatus.ACTIVE,
      },
      { upsert: true, new: true },
    );
  }

  async enrollFree(studentId: string, courseId: string, moduleId?: string) {
    return this.enrollmentModel.findOneAndUpdate(
      { studentId, courseId, moduleId: moduleId ?? null },
      {
        studentId,
        courseId,
        moduleId: moduleId ?? null,
        source: EnrollmentSource.FREE,
        status: EnrollmentStatus.ACTIVE,
      },
      { upsert: true, new: true },
    );
  }

  async grantManually(
    studentId: string,
    courseId: string,
    grantedByUserId: string,
    moduleId?: string,
    orderId?: string,
  ) {
    return this.enrollmentModel.findOneAndUpdate(
      { studentId, courseId, moduleId: moduleId ?? null },
      {
        studentId,
        courseId,
        moduleId: moduleId ?? null,
        grantedByUserId,
        orderId: orderId ?? null,
        source: EnrollmentSource.MANUAL,
        status: EnrollmentStatus.ACTIVE,
      },
      { upsert: true, new: true },
    );
  }

  /**
   * Matrícula feita pelo admin para aluno que pagou presencialmente: registra um pedido já pago
   * com método `cash` (entra nos relatórios de receita e no histórico do aluno) e ativa a
   * matrícula. amount 0 = cortesia, sem pedido.
   */
  async enrollManually(dto: ManualEnrollDto, adminUserId: string) {
    const student = await this.usersService.findById(dto.studentId);
    if (student.role !== Role.STUDENT || student.deletedAt) {
      throw new BadRequestException('Usuário informado não é um aluno ativo');
    }

    let courseId: string;
    let price: number;
    if (dto.moduleId) {
      const courseModule = await this.modulesService.findById(dto.moduleId);
      courseId = courseModule.courseId.toString();
      price = courseModule.free ? 0 : courseModule.price;
    } else {
      if (!dto.courseId) {
        throw new BadRequestException('Informe moduleId ou courseId');
      }
      const course = await this.coursesService.findById(dto.courseId);
      courseId = dto.courseId;
      price = course.free ? 0 : (course.bundlePrice ?? 0);
    }

    if (await this.canAccess(dto.studentId, courseId, dto.moduleId)) {
      throw new BadRequestException(
        'O aluno já está matriculado neste módulo/trilha',
      );
    }

    const amount = dto.amount ?? price;
    const order =
      amount > 0
        ? await this.ordersService.createPaidInCash({
            studentId: dto.studentId,
            courseId,
            moduleId: dto.moduleId,
            amount,
          })
        : null;

    const enrollment = await this.grantManually(
      dto.studentId,
      courseId,
      adminUserId,
      dto.moduleId,
      order?.id,
    );

    await this.auditService.log('enrollment.manual', {
      actorUserId: adminUserId,
      targetType: 'Enrollment',
      targetId: enrollment.id,
      metadata: {
        studentId: dto.studentId,
        courseId,
        moduleId: dto.moduleId ?? null,
        orderId: order?.id ?? null,
        amount,
        paymentMethod: order ? 'cash' : 'courtesy',
      },
    });

    return enrollment;
  }

  /** Cancela uma matrícula específica (admin). O pedido em dinheiro, se houver, fica como está. */
  async revokeById(enrollmentId: string, adminUserId: string) {
    const enrollment = await this.enrollmentModel.findById(enrollmentId);
    if (!enrollment) throw new NotFoundException('Matrícula não encontrada');
    enrollment.status = EnrollmentStatus.REVOKED;
    await enrollment.save();
    await this.auditService.log('enrollment.revoked', {
      actorUserId: adminUserId,
      targetType: 'Enrollment',
      targetId: enrollment.id,
      metadata: {
        studentId: enrollment.studentId?.toString(),
        courseId: enrollment.courseId?.toString(),
        moduleId: enrollment.moduleId?.toString() ?? null,
      },
    });
  }

  /** Matrículas ativas do curso (módulos + trilha avulsa) com aluno, origem e pagamento resolvidos. */
  async findByCourse(courseId: string) {
    const enrollments = await this.enrollmentModel
      .find({
        status: EnrollmentStatus.ACTIVE,
        $expr: idEq('$courseId', courseId),
      })
      .sort({ createdAt: -1 });

    const userIds = new Set<string>();
    const orderIds: string[] = [];
    for (const e of enrollments) {
      userIds.add(String(e.studentId));
      if (e.grantedByUserId) userIds.add(String(e.grantedByUserId));
      if (e.orderId) orderIds.push(String(e.orderId));
    }

    const [users, orders, modules] = await Promise.all([
      this.usersService.findBasicByIds([...userIds]),
      this.ordersService.findByIds(orderIds),
      this.modulesService.findTitlesByCourse(courseId),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const orderById = new Map(orders.map((o) => [o.id, o]));
    const moduleTitleById = new Map(modules.map((m) => [m.id, m.title]));

    return enrollments.map((e) => {
      const student = userById.get(String(e.studentId));
      const grantedBy = e.grantedByUserId
        ? userById.get(String(e.grantedByUserId))
        : undefined;
      const order = e.orderId ? orderById.get(String(e.orderId)) : undefined;
      const moduleId = e.moduleId ? e.moduleId.toString() : null;
      return {
        id: e.id,
        student: student
          ? {
              id: student.id,
              name: student.name,
              email: student.email,
              phone: student.phone,
            }
          : null,
        moduleId,
        moduleTitle: moduleId ? (moduleTitleById.get(moduleId) ?? null) : null,
        source: e.source,
        paymentMethod: order?.paymentMethod ?? null,
        amount: order?.amount ?? null,
        paidAt: order?.paidAt ?? null,
        grantedBy: grantedBy
          ? { id: grantedBy.id, name: grantedBy.name }
          : null,
        createdAt: (e as unknown as { createdAt?: Date }).createdAt ?? null,
      };
    });
  }

  async revoke(studentId: string, courseId: string, moduleId?: string) {
    await this.enrollmentModel.findOneAndUpdate(
      { studentId, courseId, moduleId: moduleId ?? null },
      { status: EnrollmentStatus.REVOKED },
    );
  }

  /** Matrícula ativa em qualquer módulo OU na trilha avulsa do curso — usado pro gate de avaliações. */
  async hasAnyActiveEnrollment(
    studentId: string,
    courseId: string,
  ): Promise<boolean> {
    const enrollment = await this.enrollmentModel.findOne({
      studentId,
      courseId,
      status: EnrollmentStatus.ACTIVE,
    });
    return !!enrollment;
  }

  findByStudent(studentId: string) {
    return this.enrollmentModel
      .find({ studentId, status: EnrollmentStatus.ACTIVE })
      .populate('moduleId')
      .populate('courseId');
  }
}
