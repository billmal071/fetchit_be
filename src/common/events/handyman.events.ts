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
     * The profile's `updatedAt` as this rejection committed it. The notice is
     * only delivered while the profile is still at this version, so a
     * handyman who has already resubmitted is not told to fix it again.
     */
    public readonly rejectedVersion: Date,
  ) {}
}
