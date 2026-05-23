/**
 * @module services/email
 * @description Transactional email delivery via SMTP using Nodemailer.
 *
 * Falls back gracefully when SMTP credentials are absent (ENABLE_EMAIL=false).
 * Used primarily by the digest job to send personalized AI briefings.
 */

import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { createLogger } from '../utils/logger';

const log = createLogger('EmailService');

// ─── Transporter singleton ────────────────────────────────────────────────────
let transporter: nodemailer.Transporter | null = null;

const getTransporter = (): nodemailer.Transporter | null => {
  if (!env.ENABLE_EMAIL || !env.SMTP_USER || !env.SMTP_PASS) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
      pool: true,
      maxConnections: 5,
    });
  }
  return transporter;
};

// ─── Types ────────────────────────────────────────────────────────────────────
export interface DigestArticle {
  title: string;
  source: string;
  summary?: string;
  url: string;
  publishedAt: Date;
}

export interface DigestEmailOptions {
  to: string;
  name: string;
  briefing: string;
  articles: DigestArticle[];
  frequency: 'daily' | 'weekly';
  locale?: string;
}

// ─── HTML builder ─────────────────────────────────────────────────────────────
const buildDigestHtml = (opts: DigestEmailOptions): string => {
  const dateLabel = opts.frequency === 'daily'
    ? `Daily Briefing — ${new Date().toLocaleDateString(opts.locale ?? 'en-US', { weekday: 'long', month: 'long', day: 'numeric' })}`
    : `Weekly Briefing — Week of ${new Date().toLocaleDateString(opts.locale ?? 'en-US', { month: 'long', day: 'numeric' })}`;

  const articleRows = opts.articles.map((a) => `
    <tr>
      <td style="padding:12px 0;border-bottom:1px solid #1e293b;">
        <a href="${escapeHtml(a.url)}" style="font-size:15px;font-weight:600;color:#a78bfa;text-decoration:none;">${escapeHtml(a.title)}</a>
        <p style="margin:4px 0 0;font-size:13px;color:#94a3b8;">${escapeHtml(a.source)} · ${new Date(a.publishedAt).toLocaleDateString(opts.locale ?? 'en-US')}</p>
        ${a.summary ? `<p style="margin:6px 0 0;font-size:13px;color:#cbd5e1;line-height:1.5;">${escapeHtml(a.summary)}</p>` : ''}
      </td>
    </tr>
  `).join('');

  return `<!DOCTYPE html>
<html lang="${(opts.locale ?? 'en-US').split('-')[0]}">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>NewsIntel ${dateLabel}</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:'Inter',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f172a;">
    <tr><td align="center" style="padding:40px 20px;">
      <table role="presentation" width="600" style="max-width:600px;width:100%;">
        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#7c3aed,#4f46e5);border-radius:16px 16px 0 0;padding:32px 40px;">
            <h1 style="margin:0;font-size:24px;font-weight:800;color:#fff;">🧠 NewsIntel</h1>
            <p style="margin:8px 0 0;font-size:14px;color:#c4b5fd;">${escapeHtml(dateLabel)}</p>
          </td>
        </tr>
        <!-- Greeting -->
        <tr>
          <td style="background:#1e293b;padding:24px 40px;">
            <p style="margin:0;font-size:15px;color:#e2e8f0;">Hi ${escapeHtml(opts.name)},</p>
            <p style="margin:8px 0 0;font-size:14px;color:#94a3b8;">Here is your AI-curated news intelligence briefing.</p>
          </td>
        </tr>
        <!-- AI Briefing -->
        <tr>
          <td style="background:#1e293b;padding:0 40px 24px;">
            <div style="background:#0f172a;border:1px solid #7c3aed;border-radius:12px;padding:20px;">
              <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#a78bfa;text-transform:uppercase;letter-spacing:0.05em;">✨ AI Executive Briefing</p>
              <p style="margin:0;font-size:14px;color:#e2e8f0;line-height:1.6;">${escapeHtml(opts.briefing)}</p>
            </div>
          </td>
        </tr>
        <!-- Articles -->
        <tr>
          <td style="background:#1e293b;padding:0 40px 24px;">
            <p style="margin:0 0 16px;font-size:13px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:0.05em;">Top Stories</p>
            <table role="presentation" width="100%">${articleRows}</table>
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="background:#1e293b;border-top:1px solid #334155;border-radius:0 0 16px 16px;padding:20px 40px;text-align:center;">
            <p style="margin:0;font-size:12px;color:#64748b;">You are receiving this because you opted in to ${opts.frequency} digests on NewsIntel.</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
};

const escapeHtml = (str: string): string =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// ─── Public API ───────────────────────────────────────────────────────────────
export const sendDigestEmail = async (opts: DigestEmailOptions): Promise<boolean> => {
  const t = getTransporter();
  if (!t) {
    log.debug(`Email delivery skipped (ENABLE_EMAIL=false) → ${opts.to}`);
    return false;
  }

  const subject = opts.frequency === 'daily'
    ? `Your Daily NewsIntel Briefing — ${new Date().toLocaleDateString(opts.locale ?? 'en-US', { weekday: 'short', month: 'short', day: 'numeric' })}`
    : `Your Weekly NewsIntel Digest`;

  try {
    await t.sendMail({
      from: env.SMTP_FROM,
      to: opts.to,
      subject,
      html: buildDigestHtml(opts),
      text: `NewsIntel ${subject}\n\n${opts.briefing}\n\nTop Stories:\n` +
        opts.articles.map((a) => `• ${a.title} (${a.source})\n  ${a.url}`).join('\n'),
    });
    log.info(`Digest email sent → ${opts.to} (${opts.frequency})`);
    return true;
  } catch (err) {
    log.error(`Failed to send digest to ${opts.to}:`, err);
    return false;
  }
};

export const verifySmtpConnection = async (): Promise<boolean> => {
  const t = getTransporter();
  if (!t) return false;
  try {
    await t.verify();
    log.info('SMTP connection verified');
    return true;
  } catch (err) {
    log.warn('SMTP verification failed:', err);
    return false;
  }
};
