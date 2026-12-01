/**
 * Whether a signed-in person is still locked out until they confirm their email address.
 *
 * Only someone who signed up can be unconfirmed: invited people and anyone who reset a
 * password have already proved the address by opening an emailed link. The lock applies
 * only where email can be sent, because without a transport no confirmation link exists
 * (local development and self-hosted installs with no email set up).
 */
export function needsEmailConfirmation(user: { emailVerifiedAt: Date | null }, emailConfigured: boolean): boolean {
  return emailConfigured && user.emailVerifiedAt === null;
}
