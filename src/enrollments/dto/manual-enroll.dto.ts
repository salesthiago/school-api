import { IsMongoId, IsNumber, IsOptional, Min } from 'class-validator';

export class ManualEnrollDto {
  @IsMongoId()
  studentId: string;

  /** Obrigatório só quando moduleId está ausente (matrícula direto na trilha avulsa do curso). */
  @IsOptional()
  @IsMongoId()
  courseId?: string;

  @IsOptional()
  @IsMongoId()
  moduleId?: string;

  /**
   * Valor recebido em dinheiro. Ausente = preço atual do módulo/trilha. 0 = cortesia
   * (libera o acesso sem registrar pedido).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;
}
