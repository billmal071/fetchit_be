import React from 'react';
import { Body, Container, Head, Html, Preview, Section, Text } from '@react-email/components';
import { Tailwind } from '@react-email/tailwind';
import { emailTailwindConfig } from '../tailwind.email.config';

interface GoogleLinkedEmailProps {
  username: string;
}

export function GoogleLinkedEmail({ username }: GoogleLinkedEmailProps) {
  const year = new Date().getFullYear();

  return (
    <Html>
      <Head />
      <Preview>You can now sign in to FetchIt with Google</Preview>
      <Tailwind config={emailTailwindConfig}>
        <Body className="bg-background font-sans text-gray-900">
          <Container className="mx-auto my-0 max-w-[600px] px-6 py-8">
            <Section className="rounded-t-xl bg-primary px-6 py-6 text-center">
              <Text className="m-0 text-2xl font-bold text-white">Google Sign-In Linked</Text>
            </Section>
            <Section className="bg-white px-6 py-6">
              <Text className="mb-3 text-sm leading-6 text-gray-900">Hi {username},</Text>
              <Text className="mb-3 text-sm leading-6 text-gray-900">
                You signed in with Google, so your FetchIt account is now linked to it. This email
                address had not been verified before, so to keep your account safe we removed the
                password and phone number it was registered with and signed out every other device.
              </Text>
              <Text className="mb-3 text-sm leading-6 text-gray-900">
                You can keep signing in with Google. If you also want a password, choose
                &quot;Forgot password&quot; on the sign-in page to set a new one.
              </Text>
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
