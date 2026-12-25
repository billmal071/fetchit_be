export class HandymanProfileCompletedEvent {
  constructor(
    public readonly userId: string,
    public readonly handymanProfileId: string,
    public readonly email: string,
  ) {}
}

export class HandymanDocumentsSubmittedEvent {
  constructor(
    public readonly userId: string,
    public readonly handymanProfileId: string,
    public readonly email: string,
  ) {}
}

export class HandymanVerifiedEvent {
  constructor(
    public readonly userId: string,
    public readonly handymanProfileId: string,
    public readonly email: string,
    public readonly username: string,
  ) {}
}

export class HandymanRejectedEvent {
  constructor(
    public readonly userId: string,
    public readonly handymanProfileId: string,
    public readonly email: string,
    public readonly username: string,
    public readonly reason: string,
    /**
     * The `submittedAt` of the submission this rejection decided (null for one
     * submitted before the column existed). The notice is only delivered while
     * the profile is still REJECTED for this same submission, so a handyman who
     * has already resubmitted is not told to fix it again, while an unrelated
     * profile edit (which bumps `updatedAt`) does not suppress it.
     */
    public readonly submittedAt: Date | null,
  ) {}
}
