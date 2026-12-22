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

  it('is optional during the admin-client rollout, but never blank', async () => {
    expect(await check({})).toHaveLength(0);
    expect(await check({ reviewedUpdatedAt: '' })).toHaveLength(1);
  });

  it('must be an ISO date with a timezone', async () => {
    expect(await check({ reviewedUpdatedAt: 'nope' })).toHaveLength(1);
    expect(await check({ reviewedUpdatedAt: '2026-01-15T10:30:00.000' })).toHaveLength(1);
    expect(await check({ reviewedUpdatedAt: RV })).toHaveLength(0);
  });

  it.each([
    '2026-02-30T10:00:00Z',
    '2026-01-15T24:00.1Z',
    '2026-13-01T10:00:00Z',
    '2026-01-15T25:00:00Z',
  ])('rejects the unreal timestamp %s at validation', async (value) => {
    expect((await check({ reviewedUpdatedAt: value })).length).toBeGreaterThan(0);
  });

  it('accepts offsets and no-seconds forms', async () => {
    expect(await check({ reviewedUpdatedAt: '2026-02-28T10:00:00+01:00' })).toHaveLength(0);
    expect(await check({ reviewedUpdatedAt: '2024-02-29T10:00Z' })).toHaveLength(0);
  });
});
