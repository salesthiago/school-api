import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type InstitutionDocument = HydratedDocument<Institution>;

@Schema({ timestamps: true })
export class Institution {
  @Prop({ required: true })
  name: string;

  @Prop()
  logoKey?: string;

  @Prop()
  loginBackgroundKey?: string;

  @Prop()
  registerBackgroundKey?: string;

  @Prop()
  studentBannerKey?: string;

  /** Imagem de fundo usada ao gerar o PDF do certificado — ver CertificatesService.buildPdf. */
  @Prop()
  certificateTemplateKey?: string;

  @Prop({ default: '#6C4BF4' })
  primaryColor: string;

  @Prop({ default: '#26A69A' })
  secondaryColor: string;

  @Prop()
  address?: string;

  @Prop()
  phone?: string;

  @Prop()
  email?: string;

  @Prop()
  website?: string;

  @Prop({ type: Object, default: {} })
  certificateSettings: Record<string, unknown>;

  /** Liga a vitrine pública de cursos como página inicial (frontend). */
  @Prop({ default: false })
  landingPageEnabled: boolean;

  /**
   * Desligado = o aluno não consegue comprar pelo app (sem /payments/checkout); o acesso a
   * conteúdo pago só é liberado por matrícula manual do admin (pagamento presencial).
   */
  @Prop({ default: true })
  checkoutEnabled: boolean;
}

export const InstitutionSchema = SchemaFactory.createForClass(Institution);
