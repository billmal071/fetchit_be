import { DocumentType } from '@prisma/client';

/**
 * Document types a handyman must have on file, and approved, to be verified.
 * The onboarding UI only collects an ID and a selfie, so PROOF_OF_ADDRESS stays
 * optional.
 */
export const REQUIRED_HANDYMAN_DOCUMENT_TYPES: readonly DocumentType[] = [
  DocumentType.GOVERNMENT_ID,
  DocumentType.SELFIE,
];
