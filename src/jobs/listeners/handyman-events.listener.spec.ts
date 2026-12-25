import { VerificationStatus } from '@prisma/client';
import { HandymanRejectedEvent, HandymanVerifiedEvent } from '@/common/events';
import { HandymanEventsListener } from './handyman-events.listener';
import type { EmailService } from '../services';
import type { IHandymanProfileRepository } from '@/database/repositories';

describe('HandymanEventsListener rejection notice', () => {
  const submittedAt = new Date('2026-01-15T10:30:00.000Z');
  const event = new HandymanRejectedEvent(
    'u1',
    'p1',
    'h@example.com',
    'han',
    'blurry ID',
    submittedAt,
  );

  const setup = (
    current: {
      verificationStatus: VerificationStatus;
      submittedAt: Date | null;
      updatedAt?: Date;
    } | null,
  ): { sendEmail: jest.Mock; listener: HandymanEventsListener } => {
    const sendEmail = jest.fn().mockResolvedValue(undefined);
    const profileRepo = { findById: jest.fn().mockResolvedValue(current) };
    const listener = new HandymanEventsListener(
      { sendEmail } as unknown as EmailService,
      profileRepo as unknown as IHandymanProfileRepository,
    );
    return { sendEmail, listener };
  };

  it('sends the notice while the profile is still rejected for that submission', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      submittedAt: new Date(submittedAt.getTime()),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    // The rejection template with the reason as its own field: the welcome
    // template this used to select renders neither the reason nor what to do next.
    expect(sendEmail).toHaveBeenCalledWith({
      to: 'h@example.com',
      subject: 'FetchIt Handyman Verification Update',
      template: 'handyman-rejected',
      context: { username: 'han', reason: 'blurry ID' },
    });
  });

  it('keeps the rejection reason and the email out of the application log', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      submittedAt: new Date(submittedAt.getTime()),
    });
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    const logger = (listener as unknown as { logger: Record<string, () => void> }).logger;
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => undefined),
    );

    await listener.handleHandymanRejected(event); // delivery fails: error path
    await listener.handleHandymanRejected(event); // delivered

    const logged = spies.flatMap((spy) => spy.mock.calls.flat()).map(String);
    expect(logged.some((line) => line.includes('p1'))).toBe(true);
    for (const line of logged) {
      expect(line).not.toContain('blurry ID');
      expect(line).not.toContain('h@example.com');
    }
    // The notice itself still carries the reason, to the handyman's address.
    expect(sendEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: 'h@example.com',
        context: expect.objectContaining({ reason: 'blurry ID' }),
      }),
    );
  });

  it('still sends it after an unrelated profile edit (updatedAt moved, same submission)', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      submittedAt: new Date(submittedAt.getTime()),
      updatedAt: new Date(submittedAt.getTime() + 120_000),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('sends it for a submission made before submittedAt existed (both null)', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      submittedAt: null,
    });
    const legacy = new HandymanRejectedEvent('u1', 'p1', 'h@example.com', 'han', 'blurry ID', null);
    await listener.handleHandymanRejected(legacy);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('withholds it once the handyman has resubmitted', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      submittedAt: new Date(submittedAt.getTime() + 60_000),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('withholds it when a later submission was rejected in turn', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      submittedAt: new Date(submittedAt.getTime() + 60_000),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('still sends it (and warns) when the profile re-read fails', async () => {
    const { sendEmail, listener } = setup(null);
    const profileRepo = (listener as unknown as { profileRepo: { findById: jest.Mock } })
      .profileRepo;
    profileRepo.findById.mockRejectedValueOnce(new Error('db unavailable'));
    const warn = jest
      .spyOn((listener as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);

    await listener.handleHandymanRejected(event);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].context.reason).toBe('blurry ID');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db unavailable'));
  });

  it('withholds it when the profile no longer exists', async () => {
    const { sendEmail, listener } = setup(null);
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the email out of the application log for the verified notice too', async () => {
    const { sendEmail, listener } = setup(null);
    const verified = new HandymanVerifiedEvent('u1', 'p1', 'h@example.com', 'han');
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    const logger = (listener as unknown as { logger: Record<string, () => void> }).logger;
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => undefined),
    );

    await listener.handleHandymanVerified(verified); // delivery fails: error path
    await listener.handleHandymanVerified(verified); // delivered

    const logged = spies.flatMap((spy) => spy.mock.calls.flat()).map(String);
    expect(logged.some((line) => line.includes('p1'))).toBe(true);
    for (const line of logged) {
      expect(line).not.toContain('h@example.com');
    }
    expect(sendEmail).toHaveBeenLastCalledWith({
      to: 'h@example.com',
      subject: 'Your FetchIt Handyman Account is Verified!',
      template: 'handyman-verified',
      context: { username: 'han' },
    });
  });
});
