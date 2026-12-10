import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ResendEmailProvider } from './resend-email.provider';

const payload = { to: 'a@b.co', subject: 's', html: '<p>x</p>' };

async function build(resend: unknown): Promise<ResendEmailProvider> {
  const mod = await Test.createTestingModule({
    providers: [ResendEmailProvider, { provide: ConfigService, useValue: { get: () => resend } }],
  }).compile();
  return mod.get(ResendEmailProvider);
}

describe('ResendEmailProvider', () => {
  it('boots without RESEND_API_KEY and skips sending', async () => {
    const provider = await build({ apiKey: '', from: 'x@y.z' });
    await expect(provider.sendEmail(payload)).resolves.toBeUndefined();
  });

  it('boots when the resend config is missing entirely', async () => {
    const provider = await build(undefined);
    await expect(provider.sendEmail(payload)).resolves.toBeUndefined();
  });
});
