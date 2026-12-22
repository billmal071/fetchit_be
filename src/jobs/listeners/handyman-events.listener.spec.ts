import { VerificationStatus } from '@prisma/client';
import { HandymanRejectedEvent } from '@/common/events';
import { HandymanEventsListener } from './handyman-events.listener';
import type { EmailService } from '../services';
import type { IHandymanProfileRepository } from '@/database/repositories';

describe('HandymanEventsListener rejection notice', () => {
  const rejectedAt = new Date('2026-01-15T10:30:00.000Z');
  const event = new HandymanRejectedEvent(
    'u1',
    'p1',
    'h@example.com',
    'han',
    'blurry ID',
    rejectedAt,
  );

  const setup = (
    current: { verificationStatus: VerificationStatus; updatedAt: Date } | null,
  ): { sendEmail: jest.Mock; listener: HandymanEventsListener } => {
    const sendEmail = jest.fn().mockResolvedValue(undefined);
    const profileRepo = { findById: jest.fn().mockResolvedValue(current) };
    const listener = new HandymanEventsListener(
      { sendEmail } as unknown as EmailService,
      profileRepo as unknown as IHandymanProfileRepository,
    );
    return { sendEmail, listener };
  };

  it('sends the notice while the profile is still at the rejected version', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      updatedAt: new Date(rejectedAt.getTime()),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].context.message).toContain('blurry ID');
  });

  it('withholds it once the handyman has resubmitted', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      updatedAt: new Date(rejectedAt.getTime() + 60_000),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('withholds it when a later rejection superseded this one', async () => {
    const { sendEmail, listener } = setup({
      verificationStatus: VerificationStatus.REJECTED,
      updatedAt: new Date(rejectedAt.getTime() + 60_000),
    });
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('withholds it when the profile no longer exists', async () => {
    const { sendEmail, listener } = setup(null);
    await listener.handleHandymanRejected(event);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
