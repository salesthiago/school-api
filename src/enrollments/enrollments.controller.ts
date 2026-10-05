import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { EnrollmentsService } from './enrollments.service';
import { ManualEnrollDto } from './dto/manual-enroll.dto';
import { EnrollDto } from './dto/enroll.dto';
import { ModulesService } from '../modules/modules.service';
import { CoursesService } from '../courses/courses.service';
import { CourseDocument } from '../courses/schemas/course.schema';
import { CourseModuleDocument } from '../modules/schemas/module.schema';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums/role.enum';
import {
  CurrentUser,
  JwtUser,
} from '../common/decorators/current-user.decorator';

@Controller('enrollments')
@UseGuards(JwtAuthGuard)
export class EnrollmentsController {
  constructor(
    private readonly enrollmentsService: EnrollmentsService,
    private readonly modulesService: ModulesService,
    private readonly coursesService: CoursesService,
  ) {}

  /**
   * Curso e módulo vêm populados; passam por toPublic para ganhar coverImageUrl/coverThumbUrl
   * (URLs assinadas) e não expor as chaves internas de storage.
   */
  @Get('mine')
  async findMine(@CurrentUser() user: JwtUser) {
    const enrollments = await this.enrollmentsService.findByStudent(
      user.userId,
    );
    return Promise.all(
      enrollments.map(async (enrollment) => {
        const json = enrollment.toJSON() as unknown as Record<string, unknown>;
        // Populate de curso/módulo apagado devolve null — mantém como está (o app descarta).
        const course = enrollment.courseId as unknown as CourseDocument | null;
        const module =
          enrollment.moduleId as unknown as CourseModuleDocument | null;
        if (course?.toJSON)
          json.courseId = await this.coursesService.toPublic(course);
        if (module?.toJSON)
          json.moduleId = await this.modulesService.toPublic(module);
        return json;
      }),
    );
  }

  /**
   * Auto-matrícula: só funciona para módulo/trilha gratuitos. Pagos passam pelo
   * checkout (/payments/checkout), que ativa a matrícula via webhook quando o
   * pagamento é confirmado.
   */
  @Post('enroll')
  @UseGuards(RolesGuard)
  @Roles(Role.STUDENT)
  async enroll(@Body() dto: EnrollDto, @CurrentUser() user: JwtUser) {
    if (dto.moduleId) {
      const courseModule = await this.modulesService.findById(dto.moduleId);
      if (!courseModule.free && courseModule.price > 0) {
        throw new BadRequestException(
          'Este módulo é pago; utilize o checkout para se matricular',
        );
      }
      return this.enrollmentsService.enrollFree(
        user.userId,
        courseModule.courseId.toString(),
        dto.moduleId,
      );
    }

    if (!dto.courseId) {
      throw new BadRequestException('Informe moduleId ou courseId');
    }
    const course = await this.coursesService.findById(dto.courseId);
    if (!course.free && (course.bundlePrice ?? 0) > 0) {
      throw new BadRequestException(
        'Este curso é pago; utilize o checkout para se matricular',
      );
    }
    return this.enrollmentsService.enrollFree(user.userId, dto.courseId);
  }

  /**
   * Matrícula presencial: o admin libera o acesso e o pagamento fica registrado como
   * dinheiro (pedido `cash` já pago). Funciona com o checkout ligado ou desligado.
   */
  @Post('manual')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  manualEnroll(@Body() dto: ManualEnrollDto, @CurrentUser() user: JwtUser) {
    return this.enrollmentsService.enrollManually(dto, user.userId);
  }

  /** Alunos matriculados no curso — professor só enxerga os dos próprios cursos. */
  @Get('course/:courseId')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.TEACHER)
  async findByCourse(
    @Param('courseId') courseId: string,
    @CurrentUser() user: JwtUser,
  ) {
    const course = await this.coursesService.findById(courseId);
    this.coursesService.assertOwnership(course, user);
    return this.enrollmentsService.findByCourse(courseId);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  revoke(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    return this.enrollmentsService.revokeById(id, user.userId);
  }
}
