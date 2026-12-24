import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DECORATORS } from '@nestjs/swagger/dist/constants';
import { ReviewDocumentDto, ReviewedDocumentResponseDto } from './review-document.dto';

const RV = '2026-01-15T10:30:00.000Z';
const check = (body: object): Promise<unknown[]> =>
  validate(plainToInstance(ReviewDocumentDto, body));

describe('ReviewDocumentDto', () => {
  it('accepts an omitted reviewedUpdatedAt during the admin-client rollout', async () => {
    expect(await check({ status: 'APPROVED' })).toHaveLength(0);
  });

  it('requires a non-blank reason when rejecting', async () => {
    expect(await check({ status: 'REJECTED', reviewedUpdatedAt: RV })).toHaveLength(1);
    expect(
      await check({ status: 'REJECTED', rejectionReason: '', reviewedUpdatedAt: RV }),
    ).toHaveLength(1);
    expect(
      await check({ status: 'REJECTED', rejectionReason: '   ', reviewedUpdatedAt: RV }),
    ).toHaveLength(1);
  });

  it('accepts a rejection with a reason', async () => {
    expect(
      await check({ status: 'REJECTED', rejectionReason: 'Blurry', reviewedUpdatedAt: RV }),
    ).toHaveLength(0);
  });

  it('does not require a reason when approving', async () => {
    expect(await check({ status: 'APPROVED', reviewedUpdatedAt: RV })).toHaveLength(0);
  });

  it.each([
    ['empty', ''],
    ['not a date', 'yesterday'],
    ['no timezone', '2026-01-15T10:30:00.000'],
  ])('rejects a %s reviewedUpdatedAt', async (_label, value) => {
    expect(await check({ status: 'APPROVED', reviewedUpdatedAt: value })).toHaveLength(1);
  });

  it('accepts Z and offset timestamps', async () => {
    expect(await check({ status: 'APPROVED', reviewedUpdatedAt: RV })).toHaveLength(0);
    expect(
      await check({ status: 'APPROVED', reviewedUpdatedAt: '2026-01-15T11:30:00.000+01:00' }),
    ).toHaveLength(0);
  });
});

describe('ReviewedDocumentResponseDto', () => {
  it('documents profileUpdatedAt in the OpenAPI schema, alongside the document fields', () => {
    const props: string[] = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES_ARRAY,
      ReviewedDocumentResponseDto.prototype,
    );
    expect(props).toEqual(expect.arrayContaining([':profileUpdatedAt', ':fileUrl', ':status']));
    expect(
      Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        ReviewedDocumentResponseDto.prototype,
        'profileUpdatedAt',
      ),
    ).toEqual(expect.objectContaining({ type: String, format: 'date-time' }));
  });
});
