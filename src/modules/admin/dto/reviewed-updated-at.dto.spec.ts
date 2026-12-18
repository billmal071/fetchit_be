import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ApproveHandymanDto } from './approve-handyman.dto';
import { RejectHandymanDto } from './reject-handyman.dto';

const RV = '2026-01-15T10:30:00.000Z';

describe.each([
  ['ApproveHandymanDto', ApproveHandymanDto, {}],
  ['RejectHandymanDto', RejectHandymanDto, { reason: 'unclear' }],
] as const)('%s reviewedUpdatedAt', (_name, Dto, base) => {
  const check = (body: object): Promise<unknown[]> =>
    validate(plainToInstance(Dto as new () => object, { ...base, ...body }));

  it('is required', async () => {
    expect(await check({})).toHaveLength(1);
    expect(await check({ reviewedUpdatedAt: '' })).toHaveLength(1);
  });

  it('must be an ISO date with a timezone', async () => {
    expect(await check({ reviewedUpdatedAt: 'nope' })).toHaveLength(1);
    expect(await check({ reviewedUpdatedAt: '2026-01-15T10:30:00.000' })).toHaveLength(1);
    expect(await check({ reviewedUpdatedAt: RV })).toHaveLength(0);
  });
});
