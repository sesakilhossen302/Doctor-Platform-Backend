import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';
import * as nodemailer from 'nodemailer';
import { SettingsService } from './settings.service';

const BREVO_API = 'https://api.brevo.com/v3';
const HTTP_TIMEOUT_MS = 15_000;

export type MailProvider = 'gscript' | 'brevo' | 'smtp';

type MailCreds =
  | { kind: 'gscript'; url: string; secret: string; fromName: string }
  | { kind: 'brevo'; apiKey: string; from: string; fromName: string }
  | { kind: 'smtp'; user: string; pass: string; from: string; fromName: string };

/**
 * Sends email (login codes, test mails) with one of three providers, configured in the admin dashboard.
 * The first one that is set up is used:
 *
 *  1. **Gmail via Google Apps Script (HTTPS)** — a tiny script in the admin's Google account sends
 *     from their real Gmail. Free (~100 emails/day), no SMTP, so it works on Railway Trial/Hobby.
 *  2. **Brevo API (HTTPS)** — when a Brevo API key is set (sender must be verified in Brevo).
 *  3. **Gmail SMTP** — Gmail address + Google "App password". Only where the host allows SMTP;
 *     Railway Trial/Hobby block ports 465/587, so the request just times out there.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transport?: { fingerprint: string; t: nodemailer.Transporter };

  constructor(private readonly settings: SettingsService) {}

  private async creds(): Promise<MailCreds | null> {
    const from = await this.settings.getOrEnv('mail.gmailUser', 'MAIL_GMAIL_USER');
    const fromName = (await this.settings.get('mail.fromName')) ?? 'ডাক্তার দেখান';
    const url = await this.settings.getOrEnv('mail.gscriptUrl', 'MAIL_GSCRIPT_URL');
    const secret = await this.settings.getOrEnv('mail.gscriptSecret', 'MAIL_GSCRIPT_SECRET');
    // Apps Script always sends from the Google account that deployed it, so no sender address is needed.
    if (url && secret) return { kind: 'gscript', url: url.trim(), secret: secret.trim(), fromName };
    if (!from) return null;
    const apiKey = await this.settings.getOrEnv('mail.brevoApiKey', 'BREVO_API_KEY');
    if (apiKey) return { kind: 'brevo', apiKey: apiKey.trim(), from, fromName };
    const pass = await this.settings.getOrEnv('mail.appPassword', 'MAIL_GMAIL_APP_PASSWORD');
    return pass ? { kind: 'smtp', user: from, pass: pass.replace(/\s+/g, ''), from, fromName } : null;
  }

  async configured() {
    return !!(await this.creds());
  }

  async provider(): Promise<MailProvider | null> {
    return (await this.creds())?.kind ?? null;
  }

  private async required() {
    const c = await this.creds();
    if (!c) throw new ServiceUnavailableException('Email is not configured: connect Gmail (Google Apps Script) or Brevo in Admin → Settings → Integrations');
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

  /**
   * Calls the Apps Script web app. Google answers a POST to /exec with a 302 to a one-time result
   * URL; fetch follows it with a GET, which returns the script's JSON reply.
   */
  private async gscript(c: Extract<MailCreds, { kind: 'gscript' }>, body: Record<string, unknown>) {
    let res: Response;
    try {
      res = await fetch(c.url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...body, secret: c.secret }),
        redirect: 'follow',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(`Could not reach the Google Apps Script URL (${(e as Error).message}). Check the Web app URL.`);
    }
    const raw = await res.text();
    let data: { ok?: boolean; error?: string; quota?: number; email?: string };
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(
        res.status === 404
          ? 'Google Apps Script URL not found (404). Copy the Web app URL that ends with /exec.'
          : 'Google Apps Script did not answer with JSON. In Deploy → Manage deployments, set "Execute as: Me" and "Who has access: Anyone", then deploy again.',
      );
    }
    if (!data.ok) throw new Error(`Google Apps Script: ${data.error ?? 'unknown error'}`);
    return data;
  }

  async send(to: string, subject: string, html: string, text: string) {
    const c = await this.required();
    if (c.kind === 'gscript') {
      await this.gscript(c, { action: 'send', to, subject, html, text, fromName: c.fromName });
      return;
    }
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

  /** Checks the credentials; throws a readable message on failure. Returns extra info when available. */
  async verify(): Promise<{ quota?: number; email?: string } | void> {
    const c = await this.required();
    if (c.kind === 'gscript') {
      const r = await this.gscript(c, { action: 'ping' });
      return { quota: r.quota, email: r.email };
    }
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
