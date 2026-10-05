import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  Payment,
  PaymentDocument,
  PaymentStatus,
} from './schemas/payment.schema';
import { CheckoutDto } from './dto/checkout.dto';
import { PaymentProviderRegistry } from './providers/provider-registry';
import { PaymentSettingsService } from './payment-settings.service';
import { PaymentProviderKey } from '../common/enums/payment-provider-key.enum';
import { OrdersService } from '../orders/orders.service';
import { ModulesService } from '../modules/modules.service';
import { CoursesService } from '../courses/courses.service';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { AuditService } from '../audit/audit.service';
import { InstitutionsService } from '../institutions/institutions.service';
import { JwtUser } from '../common/decorators/current-user.decorator';

@Injectable()
export class PaymentsService {
  constructor(
    @InjectModel(Payment.name) private paymentModel: Model<PaymentDocument>,
    private registry: PaymentProviderRegistry,
    private paymentSettings: PaymentSettingsService,
    private ordersService: OrdersService,
    private modulesService: ModulesService,
    private coursesService: CoursesService,
    private enrollmentsService: EnrollmentsService,
    private auditService: AuditService,
    private institutionsService: InstitutionsService,
  ) {}

  async checkout(dto: CheckoutDto, student: JwtUser) {
    if (!(await this.institutionsService.isCheckoutEnabled())) {
      throw new BadRequestException(
        'A compra online está desabilitada. Procure a secretaria para efetuar o pagamento e liberar seu acesso.',
      );
    }

    let moduleId: string | undefined;
    let courseId: string;
    let amount: number;

    if (dto.moduleId) {
      const courseModule = await this.modulesService.findById(dto.moduleId);
      if (courseModule.free || courseModule.price === 0) {
        throw new BadRequestException('Módulo gratuito não requer pagamento');
      }
      moduleId = dto.moduleId;
      courseId = courseModule.courseId.toString();
      amount = courseModule.price;
    } else {
      if (!dto.courseId) {
        throw new BadRequestException('Informe moduleId ou courseId');
      }
      const course = await this.coursesService.findById(dto.courseId);
      if (course.free || !course.bundlePrice) {
        throw new BadRequestException(
          'Trilha de aulas gratuita não requer pagamento',
        );
      }
      courseId = dto.courseId;
      amount = course.bundlePrice;
    }

    const { providerKey, config, recurring } =
      await this.paymentSettings.resolveForMethod(dto.paymentMethod);
    const provider = this.registry.get(providerKey);

    const order = await this.ordersService.create({
      studentId: student.userId,
      moduleId,
      courseId,
      amount,
      paymentMethod: dto.paymentMethod,
    });

    const charge = await provider.createCharge(
      {
        orderId: order.id,
        amount,
        method: dto.paymentMethod,
        payer: { name: student.email, email: student.email },
        recurring,
      },
      config,
    );

    const payment = await this.paymentModel.create({
      orderId: order.id,
      provider: providerKey,
      providerReference: charge.providerReference,
      status: PaymentStatus.PENDING,
      instructions: charge as unknown as Record<string, unknown>,
    });

    return { order, payment: { id: payment.id, ...charge } };
  }

  async handleWebhook(
    providerKey: PaymentProviderKey,
    rawBody: Buffer,
    headers: Record<string, string>,
  ) {
    const provider = this.registry.get(providerKey);
    const config = await this.paymentSettings.getConfigFor(providerKey);
    const event = provider.parseWebhook(rawBody, headers, config);

    const payment = await this.paymentModel.findOne({
      providerReference: event.providerReference,
    });
    if (!payment) {
      throw new BadRequestException(
        'Pagamento não encontrado para esta referência',
      );
    }

    if (event.status !== 'paid') {
      payment.status =
        event.status === 'expired'
          ? PaymentStatus.EXPIRED
          : PaymentStatus.CANCELED;
      payment.webhookPayload = event.raw as Record<string, unknown>;
      await payment.save();
      return { received: true };
    }

    if (payment.status === PaymentStatus.CONFIRMED) {
      return { received: true, alreadyProcessed: true };
    }

    payment.status = PaymentStatus.CONFIRMED;
    payment.confirmedAt = new Date();
    payment.webhookPayload = event.raw as Record<string, unknown>;
    await payment.save();

    const order = await this.ordersService.markAsPaid(
      payment.orderId.toString(),
    );
    await this.enrollmentsService.activateFromPayment(
      order.studentId.toString(),
      order.courseId.toString(),
      order.id,
      order.moduleId?.toString(),
    );

    await this.auditService.log('payment.confirmed', {
      targetType: 'Order',
      targetId: order.id,
      metadata: {
        providerReference: event.providerReference,
        amount: order.amount,
      },
    });

    return { received: true };
  }
}
