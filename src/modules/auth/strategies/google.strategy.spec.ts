import { ConfigService } from '@nestjs/config';
import { Profile } from 'passport-google-oauth20';
import { GoogleStrategy } from './google.strategy';

const makeStrategy = () =>
  new GoogleStrategy({
    get: () => ({ clientId: 'c', clientSecret: 's', callbackUrl: 'http://cb' }),
  } as unknown as ConfigService);

const profile = (emails: unknown[]) =>
  ({
    id: 'g1',
    name: { givenName: 'A', familyName: 'B' },
    emails,
    photos: [],
  }) as unknown as Profile;

describe('GoogleStrategy.validate', () => {
  it('accepts a verified email', async () => {
    const done = jest.fn();
    await makeStrategy().validate('', '', profile([{ value: 'a@b.com', verified: true }]), done);
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ email: 'a@b.com' }));
  });

  it.each([
    ['unverified', [{ value: 'a@b.com', verified: false }]],
    ['missing flag', [{ value: 'a@b.com' }]],
    ['empty email', [{ value: '', verified: true }]],
    ['no emails', []],
  ])('rejects %s', async (_n, emails) => {
    const done = jest.fn();
    await makeStrategy().validate('', '', profile(emails), done);
    expect(done).toHaveBeenCalledWith(expect.any(Error), undefined);
  });
});
