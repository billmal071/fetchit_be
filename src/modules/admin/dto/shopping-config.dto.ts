import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsISO8601,
  IsInt,
  IsNumber,
  Matches,
  Max,
  Min,
  ValidateIf,
  registerDecorator,
  ValidationOptions,
} from 'class-validator';
import { RawValue } from '@modules/shopping-requests/dto/raw-value';
import {
  MAX_FEE,
  MAX_PERCENT,
  MAX_WINDOW_MINUTES,
  hasAtMostTwoDecimals,
} from '../admin-shopping-config.validation';

/**
 * The stale check compares `new Date(value)` with the stored instant, so a token the native
 * parser cannot read (comma fractions, the basic form 20261126T10:00:00Z, ordinal and week dates,
 * which @IsISO8601 accepts) would be a permanent, misleading 409. Require what Date can parse.
 */
function IsParsableInstant(
  options?: ValidationOptions,
): (target: object, propertyName: string) => void {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'isParsableInstant',
      target: target.constructor,
      propertyName,
      options: {
        message: `${propertyName} must be an ISO 8601 date-time in the extended form, e.g. 2026-11-26T10:00:00.000Z`,
        ...options,
      },
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && !Number.isNaN(new Date(value).getTime()),
      },
    });
}

/**
 * class-validator's own maxDecimalPlaces reads the text after "." in value.toString(), which
 * throws (a 500) for exponent forms such as 1e-7. This judges the shortest decimal string
 * instead, the same rule the shared validator applies, so 1e-7 is a plain 400.
 */
function AtMostTwoDecimals(
  options?: ValidationOptions,
): (target: object, propertyName: string) => void {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'atMostTwoDecimals',
      target: target.constructor,
      propertyName,
      options: {
        message: `${propertyName} must have at most 2 decimal places`,
        ...options,
      },
      validator: {
        validate: (value: unknown) => typeof value === 'number' && hasAtMostTwoDecimals(value),
      },
    });
}

class UpdatedByDto {
  @ApiProperty() id: string;
  @ApiProperty() username: string;
}

export class ShoppingConfigResponseDto {
  @ApiProperty({ description: 'Whole NGN. The lowest shopper fee a bid may carry.', example: 500 })
  minShopperFee: number;
  @ApiProperty({
    description: 'Whole NGN. The highest shopper fee a bid may carry.',
    example: 5000,
  })
  maxShopperFee: number;
  @ApiProperty({ description: 'Whole NGN, the flat delivery fee on every request.', example: 1500 })
  deliveryFee: number;
  @ApiProperty({ description: 'Percent of the goods estimate (7.5 = 7.5%).', example: 5 })
  serviceChargePercent: number;
  @ApiProperty({
    description: 'Percent, charged on the service lines (not the goods).',
    example: 7.5,
  })
  vatPercent: number;
  @ApiProperty({ description: 'Percent of the goods estimate, a refundable cushion.', example: 10 })
  priceBufferPercent: number;
  @ApiProperty({
    description: 'Minutes bidding stays open on a new (or reopened) request.',
    example: 30,
  })
  offerWindowMinutes: number;
  @ApiProperty({ description: 'Minutes a shopper has to accept an ASSIGNED order.', example: 30 })
  shopperAcceptWindowMinutes: number;
  @ApiProperty({
    description:
      'Minutes an offer stays acceptable after bidding closes. New requests copy this value when created or reopened; existing requests keep theirs.',
    example: 1440,
  })
  offerAcceptanceWindowMinutes: number;
  @ApiProperty({ description: 'When the configuration was last changed.' })
  updatedAt: string;
  @ApiProperty({
    type: UpdatedByDto,
    nullable: true,
    description: 'The admin who last changed it; null for the seeded values.',
  })
  updatedBy: UpdatedByDto | null;
}

const fee = (description: string): PropertyDecorator =>
  ApiPropertyOptional({ description, minimum: 0, maximum: MAX_FEE, type: 'integer' });
const percent = (description: string): PropertyDecorator =>
  ApiPropertyOptional({ description, minimum: 0, maximum: MAX_PERCENT, type: 'number' });
const window = (description: string): PropertyDecorator =>
  ApiPropertyOptional({ description, minimum: 1, maximum: MAX_WINDOW_MINUTES, type: 'integer' });

/**
 * A partial edit: send only the fields to change, at least one. Every number is
 * type-checked strictly (a string or boolean is a 400, not coerced).
 */
export class UpdateShoppingConfigDto {
  @fee('Whole NGN, 0 to 1,000,000,000. Must not exceed maxShopperFee once merged.')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(0)
  @Max(MAX_FEE)
  minShopperFee?: number;

  @fee('Whole NGN, 0 to 1,000,000,000. Must not be below minShopperFee once merged.')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(0)
  @Max(MAX_FEE)
  maxShopperFee?: number;

  @fee('Whole NGN, 0 to 1,000,000,000.')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(0)
  @Max(MAX_FEE)
  deliveryFee?: number;

  @percent('0 to 100, at most two decimal places (7.5 means 7.5%).')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @AtMostTwoDecimals()
  @Min(0)
  @Max(MAX_PERCENT)
  serviceChargePercent?: number;

  @percent('0 to 100, at most two decimal places.')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @AtMostTwoDecimals()
  @Min(0)
  @Max(MAX_PERCENT)
  vatPercent?: number;

  @percent('0 to 100, at most two decimal places.')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @AtMostTwoDecimals()
  @Min(0)
  @Max(MAX_PERCENT)
  priceBufferPercent?: number;

  @window('Minutes, 1 to 43,200 (30 days).')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(1)
  @Max(MAX_WINDOW_MINUTES)
  offerWindowMinutes?: number;

  @window('Minutes, 1 to 43,200 (30 days).')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(1)
  @Max(MAX_WINDOW_MINUTES)
  shopperAcceptWindowMinutes?: number;

  @window('Minutes, 1 to 43,200 (30 days).')
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = leave alone; null is an error
  @IsInt()
  @Min(1)
  @Max(MAX_WINDOW_MINUTES)
  offerAcceptanceWindowMinutes?: number;

  @ApiPropertyOptional({
    description:
      'Optimistic-lock token: the `updatedAt` of the configuration as you loaded it (from GET or from the last PATCH response), unchanged. ' +
      'If the configuration was changed by anyone since, nothing is written and the answer is 409 SHOPPING_CONFIG_STALE (reload and ' +
      're-apply your edit); that includes an edit that would have changed nothing. Omit it to apply the edit to whatever is stored (the previous behaviour).',
    example: '2026-11-26T10:00:00.000Z',
    format: 'date-time',
  })
  @RawValue()
  @ValidateIf((_object, value) => value !== undefined) // absent = no check; null is an error
  @IsISO8601({ strict: true, strictSeparator: true })
  // A full instant with an explicit zone, so it cannot be read as local time.
  @Matches(/T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/i, {
    message:
      'expectedUpdatedAt must be an ISO 8601 date-time with a time zone, e.g. 2026-11-26T10:00:00.000Z',
  })
  // ISO 8601 allows a comma as the fraction separator, which `new Date()` cannot read: it would
  // become an Invalid Date and a permanent, misleading 409. Accept the point form only.
  @Matches(/^[^,]*$/, {
    message: 'expectedUpdatedAt must use a point, not a comma, before the fraction of a second',
  })
  @IsParsableInstant()
  expectedUpdatedAt?: string;
}
