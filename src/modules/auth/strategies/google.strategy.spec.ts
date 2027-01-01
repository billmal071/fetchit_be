import { ConfigService } from '@nestjs/config';
import { Profile } from 'passport-google-oauth20';
import { GoogleStrategy } from './google.strategy';

describe('GoogleStrategy.validate', () => {
  const strategy = new GoogleStrategy({
    get: () => ({ clientId: 'c', clientSecret: 's', callbackUrl: 'http://cb' }),
  } as unknown as ConfigService);

  const validate = async (emails: unknown): Promise<jest.Mock> => {
    const done = jest.fn();
    const profile = { id: 'g1', name: { givenName: 'A', familyName: 'B' }, emails, photos: [] };
    await strategy.validate('', '', profile as unknown as Profile, done);
    expect(done).toHaveBeenCalledTimes(1);
    return done;
  };

  it.each([true, 'true'])('accepts an email Google reports as verified (%p)', async (verified) => {
    const done = await validate([{ value: 'a@b.com', verified }]);

    expect(done).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ googleId: 'g1', email: 'a@b.com' }),
    );
  });

  it.each([
    ['an unverified email', [{ value: 'a@b.com', verified: false }]],
    ["the string 'false'", [{ value: 'a@b.com', verified: 'false' }]],
    ['no verified flag', [{ value: 'a@b.com' }]],
    ['an empty email', [{ value: '', verified: true }]],
    ['no emails', []],
    ['no email scope', undefined],
  ])('refuses %s', async (_case, emails) => {
    const done = await validate(emails);

    expect(done).toHaveBeenCalledWith(null, false, {
      message: 'Google email is missing or not verified',
    });
  });
});
