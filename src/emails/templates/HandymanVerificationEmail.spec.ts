import { isValidElement, type ReactNode } from 'react';
import { HandymanVerificationEmail } from './HandymanVerificationEmail';

type Props = Parameters<typeof HandymanVerificationEmail>[0];

/**
 * Every text node in the element tree the component returns. Rendering to
 * markup is not an option here: the Tailwind wrapper suspends under
 * synchronous rendering.
 */
const textNodes = (node: ReactNode): string[] => {
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textNodes);
  if (isValidElement<{ children?: ReactNode }>(node)) return textNodes(node.props.children);
  return [];
};

/** True if any element in the tree injects raw HTML instead of text children. */
const injectsRawHtml = (node: ReactNode): boolean => {
  if (Array.isArray(node)) return node.some(injectsRawHtml);
  if (!isValidElement<{ children?: ReactNode; dangerouslySetInnerHTML?: unknown }>(node)) {
    return false;
  }
  return node.props.dangerouslySetInnerHTML !== undefined || injectsRawHtml(node.props.children);
};

const textOf = (props: Props): string[] => textNodes(HandymanVerificationEmail(props));

describe('HandymanVerificationEmail', () => {
  it('tells a rejected handyman the reason and how to resubmit', () => {
    const text = textOf({ outcome: 'rejected', username: 'han', reason: 'blurry ID' });

    expect(text).toContain('Verification Not Approved');
    expect(text).toContain('blurry ID');
    expect(text.join(' ')).toMatch(/resubmit them for review/);
    expect(text.join(' ')).not.toMatch(/Welcome to FetchIt/);
  });

  it('carries the reason as a text node, so markup in it is escaped rather than rendered', () => {
    const reason = '<img src=x onerror=alert(1)> & "retake" the photo';
    const tree = HandymanVerificationEmail({ outcome: 'rejected', username: 'han', reason });

    // Verbatim as text: React escapes text children when it serialises them.
    expect(textNodes(tree)).toContain(reason);
    expect(injectsRawHtml(tree)).toBe(false);
  });

  it('omits the reason block but keeps the next steps when no reason was given', () => {
    const text = textOf({ outcome: 'rejected', username: 'han', reason: '   ' });

    expect(text).not.toContain('Here is what our team said:');
    expect(text.join(' ')).toMatch(/resubmit them for review/);
  });

  it('confirms verification without showing a reason', () => {
    const text = textOf({ outcome: 'verified', username: 'han', reason: 'blurry ID' });

    expect(text).toContain("You're Verified!");
    expect(text.join(' ')).toMatch(/start receiving service\s+requests/);
    expect(text).not.toContain('blurry ID');
  });
});
