import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ResendEmailProvider } from './resend-email.provider';

const mockSend = jest.fn();
const MockResend = jest.fn().mockImplementation(() => ({ emails: { send: mockSend } }));
jest.mock('resend', () => ({
  Resend: function (key: string) {
    return MockResend(key);
  },
}));

const payload = { to: 'a@b.co', subject: 's', html: '<p>x</p>' };

async function build(resend: unknown): Promise<ResendEmailProvider> {
  const mod = await Test.createTestingModule({
    providers: [ResendEmailProvider, { provide: ConfigService, useValue: { get: () => resend } }],
  }).compile();
  return mod.get(ResendEmailProvider);
}

describe('ResendEmailProvider', () => {
  beforeEach(() => {
    mockSend.mockReset();
    MockResend.mockClear();
  });

  describe('without RESEND_API_KEY', () => {
    it('boots and skips sending without constructing a client', async () => {
      const provider = await build({ apiKey: '', from: 'x@y.z' });
      await expect(provider.sendEmail(payload)).resolves.toBeUndefined();
      expect(MockResend).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('boots when the resend config is missing entirely', async () => {
      const provider = await build(undefined);
      await expect(provider.sendEmail(payload)).resolves.toBeUndefined();
      expect(MockResend).not.toHaveBeenCalled();
    });
  });

  describe('with RESEND_API_KEY', () => {
    it('reuses one client, passes `from` through and sends the payload', async () => {
      mockSend.mockResolvedValue({ data: { id: 'e1' }, error: null });
      const provider = await build({ apiKey: 'key', from: 'FetchIt <no-reply@fetchit.test>' });

      await provider.sendEmail(payload);
      await provider.sendEmail(payload);

      expect(MockResend).toHaveBeenCalledTimes(1);
      expect(MockResend).toHaveBeenCalledWith('key');
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend).toHaveBeenCalledWith({
        from: 'FetchIt <no-reply@fetchit.test>',
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
      });
    });

    it('rethrows an error result from Resend', async () => {
      mockSend.mockResolvedValue({ data: null, error: { message: 'domain not verified' } });
      const provider = await build({ apiKey: 'key', from: 'x@y.z' });
      await expect(provider.sendEmail(payload)).rejects.toThrow('domain not verified');
    });
  });

  it('never writes the recipient address to the log, configured or not', async () => {
    const recipient = { ...payload, to: 'jane.doe@example.com' };
    const logged: string[] = [];
    const capture = (provider: ResendEmailProvider): void => {
      const logger = (provider as unknown as { logger: Record<string, () => void> }).logger;
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
          logged.push(...args.map(String));
        });
      }
    };

    const unconfigured = await build({ apiKey: '', from: 'x@y.z' });
    capture(unconfigured);
    await unconfigured.sendEmail(recipient);

    mockSend.mockResolvedValue({ data: { id: 'e1' }, error: null });
    const configured = await build({ apiKey: 'key', from: 'x@y.z' });
    capture(configured);
    await configured.sendEmail(recipient);

    expect(logged).toHaveLength(2);
    for (const line of logged) {
      expect(line).toContain('j***@example.com');
      expect(line).not.toContain('jane.doe');
    }
  });
});
