import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { VerificationStatus } from '@prisma/client';
import { EVENTS } from '@/common/constants';
import { HANDYMAN_PROFILE_REPOSITORY, IHandymanProfileRepository } from '@/database/repositories';
import {
  HandymanVerifiedEvent,
  HandymanRejectedEvent,
  HandymanDocumentsSubmittedEvent,
} from '@/common/events';
import { EmailService } from '../services';

@Injectable()
export class HandymanEventsListener {
  private readonly logger = new Logger(HandymanEventsListener.name);

  constructor(
    private readonly emailService: EmailService,
    @Inject(HANDYMAN_PROFILE_REPOSITORY)
    private readonly profileRepo: IHandymanProfileRepository,
  ) {}

  @OnEvent(EVENTS.HANDYMAN_VERIFIED)
  async handleHandymanVerified(event: HandymanVerifiedEvent): Promise<void> {
    try {
      // Ids only, as for the rejection notice: the address stays out of the log.
      this.logger.log(`Handyman verified: profile ${event.handymanProfileId}`);
      await this.emailService.sendEmail({
        to: event.email,
        subject: 'Your FetchIt Handyman Account is Verified!',
        template: 'welcome',
        context: {
          username: event.username,
          message:
            'Your handyman account has been verified. You can now start receiving service requests!',
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to send verification email for handyman profile ${event.handymanProfileId}:`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  @OnEvent(EVENTS.HANDYMAN_REJECTED)
  async handleHandymanRejected(event: HandymanRejectedEvent): Promise<void> {
    try {
      // Deliver from the committed state: if the profile has moved on since
      // this rejection (the handyman resubmitted, whether or not that later
      // submission was rejected in turn), this notice is stale. Compared by
      // submission, not `updatedAt`: editing the profile while REJECTED (e.g.
      // the bio) is not a resubmission and must not suppress the notice.
      let stale = false;
      try {
        const current = await this.profileRepo.findById(event.handymanProfileId);
        stale =
          current?.verificationStatus !== VerificationStatus.REJECTED ||
          (current.submittedAt?.getTime() ?? null) !== (event.submittedAt?.getTime() ?? null);
      } catch (error) {
        // The staleness check is a refinement; failing to run it must not drop
        // a rejection the admin committed. Send it, and say so.
        this.logger.warn(
          `Could not re-read handyman profile ${event.handymanProfileId} before the ` +
            `rejection notice (${error instanceof Error ? error.message : error}); sending it unchecked`,
        );
      }
      if (stale) {
        this.logger.log(
          `Skipping stale rejection notice for handyman profile ${event.handymanProfileId}`,
        );
        return;
      }
      // Ids only: the reason is the admin's free text about a KYC document
      // (it lives in the review and audit records and goes out in the notice
      // itself), and neither it nor the email belongs in application logs.
      this.logger.log(`Sending rejection notice for handyman profile ${event.handymanProfileId}`);
      await this.emailService.sendEmail({
        to: event.email,
        subject: 'FetchIt Handyman Verification Update',
        template: 'welcome',
        context: {
          username: event.username,
          message: `Your handyman verification was not approved. Reason: ${event.reason}. You can resubmit your documents.`,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to send rejection email for handyman profile ${event.handymanProfileId}:`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  @OnEvent(EVENTS.HANDYMAN_DOCUMENTS_SUBMITTED)
  async handleDocumentsSubmitted(event: HandymanDocumentsSubmittedEvent): Promise<void> {
    try {
      this.logger.log(
        `Handyman documents submitted for review: profile ${event.handymanProfileId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to handle documents submitted event:`,
        error instanceof Error ? error.stack : error,
      );
    }
  }
}
