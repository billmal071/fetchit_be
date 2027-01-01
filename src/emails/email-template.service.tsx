import { Injectable } from '@nestjs/common';
import { render } from '@react-email/render';
import { WelcomeEmail } from './templates/WelcomeEmail';
import { PasswordResetEmail } from './templates/PasswordResetEmail';
import { EmailVerificationEmail } from './templates/EmailVerificationEmail';
import { GoogleLinkedEmail } from './templates/GoogleLinkedEmail';
import { ShopperApplicationEmail } from './templates/ShopperApplicationEmail';
import { HandymanVerificationEmail } from './templates/HandymanVerificationEmail';

export type TemplateName = 'welcome' | 'password-reset' | 'email-verification'
  | 'google-linked'
  | 'shopper-approved'
  | 'shopper-needs-update'
  | 'handyman-verified'
  | 'handyman-rejected';

@Injectable()
export class EmailTemplateService {
  async renderTemplate(template: TemplateName, context: Record<string, unknown>): Promise<string> {
    switch (template) {
      case 'welcome':
        return render(
          <WelcomeEmail username={String(context.username ?? '')} />,
          { pretty: true },
        );
      case 'password-reset':
        return render(
          <PasswordResetEmail
            username={String(context.username ?? '')}
            resetUrl={String(context.resetUrl ?? '')}
          />,
          { pretty: true },
        );
      case 'email-verification':
        return render(
          <EmailVerificationEmail
            username={String(context.username ?? '')}
            verificationUrl={String(context.verificationUrl ?? '')}
          />,
          { pretty: true },
        );
      case 'google-linked':
        return render(
          <GoogleLinkedEmail
            username={String(context.username ?? '')}
            passwordRemoved={context.passwordRemoved === true}
          />,
          { pretty: true },
        );
      case 'shopper-approved':
        return render(
          <ShopperApplicationEmail
            outcome="approved"
            username={String(context.username ?? '')}
          />,
          { pretty: true },
        );
      case 'shopper-needs-update':
        return render(
          <ShopperApplicationEmail
            outcome="needs-update"
            username={String(context.username ?? '')}
            reason={String(context.reason ?? '')}
          />,
          { pretty: true },
        );
      case 'handyman-verified':
        return render(
          <HandymanVerificationEmail
            outcome="verified"
            username={String(context.username ?? '')}
          />,
          { pretty: true },
        );
      case 'handyman-rejected':
        return render(
          <HandymanVerificationEmail
            outcome="rejected"
            username={String(context.username ?? '')}
            reason={String(context.reason ?? '')}
          />,
          { pretty: true },
        );
      default:
        return `<p>${JSON.stringify(context)}</p>`;
    }
  }
}

