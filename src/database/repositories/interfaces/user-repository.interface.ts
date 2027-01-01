import { User, Prisma, UserRole } from '@prisma/client';
import { ISoftDeleteRepository } from './base-repository.interface';

/** Outcome of {@link IUserRepository.linkGoogleAccount}. */
export type GoogleLinkResult =
  | {
      outcome: 'linked';
      user: User;
      /** True when the email was unproven, so the old password and sessions were dropped. */
      credentialsCleared: boolean;
    }
  /** A concurrent callback for the same Google account got here first. */
  | { outcome: 'already_linked'; user: User }
  | { outcome: 'not_active' | 'other_google_account' | 'not_found' };

/**
 * User Repository Interface
 *
 * Defines all data access operations for User entity.
 * This abstraction allows for easy testing and potential
 * database provider swapping.
 */
export interface IUserRepository extends ISoftDeleteRepository<
  User,
  Prisma.UserCreateInput,
  Prisma.UserUpdateInput
> {
  /**
   * Find user by email
   */
  findByEmail(email: string): Promise<User | null>;

  /**
   * Find user by username
   */
  findByUsername(username: string): Promise<User | null>;

  /**
   * Find user by Google ID (OAuth)
   */
  findByGoogleId(googleId: string): Promise<User | null>;

  /**
   * Link a Google account to an existing user, matched on an email Google has
   * verified.
   *
   * Runs in one transaction under the user row lock (see lockUserRow) and
   * decides on the row as it is under that lock:
   * - the account must still have the email Google verified;
   * - a SUSPENDED or INACTIVE account is never linked or reactivated;
   * - an account already linked to another Google account keeps that link;
   * - if the account's email was never verified, whoever registered it has not
   *   shown that they own the address. The password and phone they chose are
   *   removed, every refresh session is revoked, and earlier access tokens fall
   *   behind the token cutoff. A verified account keeps all of these.
   */
  linkGoogleAccount(
    userId: string,
    google: { googleId: string; email: string; avatar?: string },
  ): Promise<GoogleLinkResult>;

  /**
   * Update user's last login timestamp
   */
  updateLastLogin(id: string): Promise<void>;

  /**
   * Update user's password
   */
  updatePassword(id: string, hashedPassword: string): Promise<void>;

  /**
   * Update user's email verification status
   */
  updateEmailVerified(id: string, verified: boolean): Promise<void>;

  /**
   * Update user's role
   */
  updateRole(id: string, role: UserRole): Promise<User>;

  /**
   * Check if email exists
   */
  emailExists(email: string): Promise<boolean>;

  /**
   * Check if username exists
   */
  usernameExists(username: string): Promise<boolean>;
}

export const USER_REPOSITORY = Symbol('USER_REPOSITORY');
