import React from 'react';
import { Body, Container, Head, Html, Preview, Section, Text } from '@react-email/components';
import { Tailwind } from '@react-email/tailwind';
import { emailTailwindConfig } from '../tailwind.email.config';

interface HandymanVerificationEmailProps {
  outcome: 'verified' | 'rejected';
  username: string;
  /** The admin's reason; only shown when the verification is rejected. */
  reason?: string;
}

export function HandymanVerificationEmail({
  outcome,
  username,
  reason,
}: HandymanVerificationEmailProps) {
  const year = new Date().getFullYear();
  const verified = outcome === 'verified';
  const shownReason = reason?.trim();

  return (
    <Html>
      <Head />
      <Preview>
        {verified
          ? 'Your FetchIt handyman account is verified'
          : 'Your FetchIt handyman verification was not approved'}
      </Preview>
      <Tailwind config={emailTailwindConfig}>
        <Body className="bg-background font-sans text-gray-900">
          <Container className="mx-auto my-0 max-w-[600px] px-6 py-8">
            <Section className="rounded-t-xl bg-primary px-6 py-6 text-center">
              <Text className="m-0 text-2xl font-bold text-white">
                {verified ? "You're Verified!" : 'Verification Not Approved'}
              </Text>
            </Section>
            <Section className="bg-white px-6 py-6">
              <Text className="mb-3 text-sm leading-6 text-gray-900">Hi {username},</Text>
              {verified ? (
                <Text className="mb-3 text-sm leading-6 text-gray-900">
                  Your handyman account has been verified. You can now start receiving service
                  requests.
                </Text>
              ) : (
                <>
                  <Text className="mb-3 text-sm leading-6 text-gray-900">
                    We reviewed the documents you submitted and could not approve your handyman
                    verification this time.
                  </Text>
                  {shownReason ? (
                    <>
                      <Text className="mb-3 text-sm leading-6 text-gray-900">
                        Here is what our team said:
                      </Text>
                      {/* A text child, never raw HTML: the reason is admin-entered free text and
                          React escapes it on render. */}
                      <Text className="mb-3 rounded-lg bg-gray-50 px-4 py-3 text-sm leading-6 text-gray-900">
                        {shownReason}
                      </Text>
                    </>
                  ) : null}
                  <Text className="mb-3 text-sm leading-6 text-gray-900">
                    You can try again: open the FetchIt app, replace the documents that need
                    attention, and resubmit them for review.
                  </Text>
                </>
              )}
            </Section>
            <Section className="rounded-b-xl bg-gray-50 px-6 py-4 text-center">
              <Text className="m-0 text-xs text-muted">© {year} FetchIt. All rights reserved.</Text>
            </Section>
          </Container>
        </Body>
      </Tailwind>
    </Html>
  );
}
