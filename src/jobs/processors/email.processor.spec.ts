import type { Job } from 'bullmq';
import type { IEmailProvider } from '@/common/interfaces';
import type { EmailTemplateService } from '@/emails/email-template.service';
import type { IEmailJob } from '../queues';
import { EmailProcessor } from './email.processor';

describe('EmailProcessor', () => {
  const job = {
    id: 'job-1',
    name: 'send-email',
    data: {
      to: 'jane.doe@example.com',
      subject: 'Test',
      template: 'welcome',
      context: { username: 'user1' },
    },
  } as unknown as Job<IEmailJob>;

  const setup = (): { processor: EmailProcessor; sendEmail: jest.Mock; logged: string[] } => {
    const sendEmail = jest.fn().mockResolvedValue(undefined);
    const processor = new EmailProcessor(
      { sendEmail } as unknown as IEmailProvider,
      {
        renderTemplate: jest.fn().mockResolvedValue('<html>test</html>'),
      } as unknown as EmailTemplateService,
    );
    const logged: string[] = [];
    const logger = (processor as unknown as { logger: Record<string, () => void> }).logger;
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(...args.map(String));
      });
    }
    return { processor, sendEmail, logged };
  };

  it('renders the template and sends to the full address', async () => {
    const { processor, sendEmail } = setup();
    await processor.process(job);
    expect(sendEmail).toHaveBeenCalledWith({
      to: 'jane.doe@example.com',
      subject: 'Test',
      html: '<html>test</html>',
    });
  });

  it('never writes the recipient address to the log, on success or failure', async () => {
    const { processor, sendEmail, logged } = setup();
    await processor.process(job);
    sendEmail.mockRejectedValueOnce(new Error('provider down'));
    await expect(processor.process(job)).rejects.toThrow('provider down');

    expect(logged.some((line) => line.includes('j***@example.com'))).toBe(true);
    for (const line of logged) {
      expect(line).not.toContain('jane.doe');
    }
  });
});
