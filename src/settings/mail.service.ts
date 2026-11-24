import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';
import * as nodemailer from 'nodemailer';
import { SettingsService } from './settings.service';

const BREVO_API = 'https://api.brevo.com/v3';
const HTTP_TIMEOUT_MS = 15_000;

type MailCreds =
  | { kind: 'brevo'; apiKey: string; from: string; fromName: string }
  | { kind: 'smtp'; user: string; pass: string; from: string; fromName: string };

/**
 * Sends email (login codes, test mails) with one of two providers, configured in the admin dashboard:
 *
 *  - **Brevo API (HTTPS)** — preferred when a Brevo API key is set. Works everywhere, including hosts
 *    that block outbound SMTP (Railway Trial/Hobby block ports 465/587).
 *  - **Gmail SMTP** — Gmail address + Google "App password". Only where SMTP is allowed.
 *
 * The sender address is the "Gmail address" field (for Brevo it must be a verified sender there).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transport?: { fingerprint: string; t: nodemailer.Transporter };

  constructor(private readonly settings: SettingsService) {}

  private async creds(): Promise<MailCreds | null> {
    const from = await this.settings.getOrEnv('mail.gmailUser', 'MAIL_GMAIL_USER');
    const fromName = (await this.settings.get('mail.fromName')) ?? 'ডাক্তার দেখান';
    if (!from) return null;
    const apiKey = await this.settings.getOrEnv('mail.brevoApiKey', 'BREVO_API_KEY');
    if (apiKey) return { kind: 'brevo', apiKey: apiKey.trim(), from, fromName };
    const pass = await this.settings.getOrEnv('mail.appPassword', 'MAIL_GMAIL_APP_PASSWORD');
    return pass ? { kind: 'smtp', user: from, pass: pass.replace(/\s+/g, ''), from, fromName } : null;
  }

  async configured() {
    return !!(await this.creds());
  }

  async provider(): Promise<'brevo' | 'smtp' | null> {
    return (await this.creds())?.kind ?? null;
  }

  private async required() {
    const c = await this.creds();
    if (!c) throw new ServiceUnavailableException('Email is not configured: add the sender address and a Brevo API key (or Gmail App password) in Admin → Settings → Integrations');
    return c;
  }

  private smtp(c: Extract<MailCreds, { kind: 'smtp' }>) {
    const fingerprint = createHash('sha256').update(`${c.user}:${c.pass}`).digest('hex');
    if (this.transport?.fingerprint !== fingerprint) {
      this.transport = {
        fingerprint,
        t: nodemailer.createTransport({
          service: 'gmail',
          auth: { user: c.user, pass: c.pass },
          pool: true,
          maxConnections: 3,
          // Fail fast instead of hanging ~2 minutes when the host blocks SMTP.
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 20_000,
        }),
      };
    }
    return this.transport.t;
  }

  private async brevo(apiKey: string, path: string, body?: unknown) {
    const res = await fetch(`${BREVO_API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'api-key': apiKey, accept: 'application/json', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) throw new Error(`Brevo ${res.status}: ${data.message ?? res.statusText}`);
    return data;
  }

  async send(to: string, subject: string, html: string, text: string) {
    const c = await this.required();
    if (c.kind === 'brevo') {
      await this.brevo(c.apiKey, '/smtp/email', {
        sender: { email: c.from, name: c.fromName },
        to: [{ email: to }],
        subject,
        htmlContent: html,
        textContent: text,
      });
      return;
    }
    try {
      await this.smtp(c).sendMail({ from: `"${c.fromName}" <${c.from}>`, to, subject, html, text });
    } catch (e) {
      throw new Error(smtpHint(e as Error));
    }
  }

  async sendOtp(to: string, code: string) {
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;border:1px solid #e3e8ee;border-radius:16px">
        <h2 style="color:#0d8478;margin:0 0 8px">ডাক্তার দেখান</h2>
        <p style="color:#334155">আপনার লগইন কোড:</p>
        <p style="font-size:32px;letter-spacing:8px;font-weight:bold;color:#0f1b2a;margin:8px 0">${code}</p>
        <p style="color:#64748b;font-size:13px">কোডটি ৫ মিনিট পর্যন্ত বৈধ। কাউকে এই কোড বলবেন না।<br/>Your login code is valid for 5 minutes. Never share it.</p>
      </div>`;
    await this.send(to, `আপনার লগইন কোড ${code}`, html, `আপনার লগইন কোড: ${code} (৫ মিনিট বৈধ)। Your login code: ${code}`);
    this.logger.log(`OTP email sent to ${to.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
  }

  /** Checks the credentials; throws a readable message on failure. */
  async verify() {
    const c = await this.required();
    if (c.kind === 'brevo') {
      await this.brevo(c.apiKey, '/account');
      return;
    }
    try {
      await this.smtp(c).verify();
    } catch (e) {
      throw new Error(smtpHint(e as Error));
    }
  }
}

function smtpHint(e: Error) {
  const msg = e.message ?? String(e);
  if (/timeout|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(msg)) {
    return `Could not reach Gmail's mail server (${msg}). The hosting provider is probably blocking SMTP (Railway Trial/Hobby plans do) — add a Brevo API key instead.`;
  }
  if (/Invalid login|535|BadCredentials|Username and Password not accepted/i.test(msg)) {
    return 'Gmail rejected the login. Use a Google App password (not your normal password) and check the Gmail address.';
  }
  return msg;
}
