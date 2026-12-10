import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ReviewDocumentDto } from './review-document.dto';

const check = (body: object): Promise<unknown[]> =>
  validate(plainToInstance(ReviewDocumentDto, body));

describe('ReviewDocumentDto', () => {
  it('requires a non-blank reason when rejecting', async () => {
    expect(await check({ status: 'REJECTED' })).toHaveLength(1);
    expect(await check({ status: 'REJECTED', rejectionReason: '' })).toHaveLength(1);
    expect(await check({ status: 'REJECTED', rejectionReason: '   ' })).toHaveLength(1);
  });

  it('accepts a rejection with a reason', async () => {
    expect(await check({ status: 'REJECTED', rejectionReason: 'Blurry' })).toHaveLength(0);
  });

  it('does not require a reason when approving', async () => {
    expect(await check({ status: 'APPROVED' })).toHaveLength(0);
  });
});
