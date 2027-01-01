import { isValidElement, type ReactNode } from 'react';
import { GoogleLinkedEmail } from './GoogleLinkedEmail';

/** Every text node in the element tree; see HandymanVerificationEmail.spec.ts. */
const textNodes = (node: ReactNode): string[] => {
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textNodes);
  if (isValidElement<{ children?: ReactNode }>(node)) return textNodes(node.props.children);
  return [];
};

const textOf = (passwordRemoved: boolean): string =>
  textNodes(GoogleLinkedEmail({ username: 'amaka', passwordRemoved })).join(' ');

describe('GoogleLinkedEmail', () => {
  it('says the old password is gone when it was removed', () => {
    const text = textOf(true);

    expect(text).toMatch(/we removed the password and phone number/);
    expect(text).not.toMatch(/still works/);
  });

  it('tells the owner to replace a password they did not set when it was kept', () => {
    const text = textOf(false);

    expect(text).toMatch(/still works too/);
    expect(text).toMatch(/If you did not set that password yourself/);
    expect(text).not.toMatch(/we removed/);
  });
});
