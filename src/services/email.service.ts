import nodemailer, { type Transporter } from "nodemailer";
import { BRAND_NAME } from "../config/constants.ts";
import { env } from "../config/env.ts";
import { serviceUnavailable } from "../utils/errors.ts";
import { logger } from "./notification.service.ts";

export type EmailOtpPurpose = "auth" | "register" | "email_change";

let cachedTransporter: Transporter | null = null;

function isEmailSenderConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.EMAIL_FROM);
}

function getTransporter(): Transporter {
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ...(env.SMTP_USER && env.SMTP_PASS
        ? {
            auth: {
              user: env.SMTP_USER,
              pass: env.SMTP_PASS,
            },
          }
        : {}),
    });
  }
  return cachedTransporter;
}

function buildOtpEmailContent(code: string, purpose: EmailOtpPurpose) {
  let subject: string;
  let heading: string;
  let description: string;

  if (purpose === "email_change") {
    subject = `رمز تأكيد تغيير البريد الإلكتروني - ${BRAND_NAME}`;
    heading = "تأكيد البريد الإلكتروني الجديد";
    description = "استخدم الرمز التالي لتأكيد تغيير البريد الإلكتروني لحسابك:";
  } else if (purpose === "register") {
    subject = `رمز تأكيد البريد الإلكتروني - ${BRAND_NAME}`;
    heading = "تأكيد البريد الإلكتروني";
    description = "استخدم الرمز التالي لتأكيد بريدك الإلكتروني ومتابعة إنشاء حسابك:";
  } else {
    subject = `رمز تسجيل الدخول - ${BRAND_NAME}`;
    heading = "تسجيل الدخول إلى حسابك";
    description = "استخدم الرمز التالي لإتمام تسجيل الدخول إلى حسابك:";
  }

  const text = `${heading}\n${description}\n\n${code}\n\nالرمز صالح لمدة 5 دقائق. إذا لم تطلب هذا الرمز، يمكنك تجاهل هذه الرسالة.`;

  const html = `<!doctype html>
<html lang="ar" dir="rtl">
  <body style="font-family: Arial, sans-serif; direction: rtl; text-align: right; background: #f7f7f7; padding: 24px;">
    <div style="max-width: 480px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 28px; border: 1px solid #e5e7eb;">
      <h2 style="margin: 0 0 12px; color: #111827;">${heading}</h2>
      <p style="margin: 0 0 20px; color: #374151; line-height: 1.6;">${description}</p>
      <div style="font-size: 28px; font-weight: 700; letter-spacing: 6px; text-align: center; padding: 14px; background: #f3f4f6; border-radius: 8px; color: #111827; direction: ltr;">
        ${code}
      </div>
      <p style="margin: 20px 0 0; font-size: 13px; color: #6b7280;">
        الرمز صالح لمدة 5 دقائق فقط. إذا لم تطلب هذا الرمز، يمكنك تجاهل هذه الرسالة بأمان.
      </p>
    </div>
  </body>
</html>`;

  return { subject, text, html };
}

/**
 * Sends a 6-digit OTP via SMTP (nodemailer). In development without SMTP env keys it logs the code
 * clearly so local flows keep working; in production it fails loudly with 503 EMAIL_NOT_CONFIGURED.
 */
export async function sendEmailOtp(
  email: string,
  code: string,
  purpose: EmailOtpPurpose = "auth",
): Promise<void> {
  if (!isEmailSenderConfigured()) {
    if (env.NODE_ENV === "production") {
      throw serviceUnavailable("خدمة إرسال البريد الإلكتروني غير متاحة حالياً", "EMAIL_NOT_CONFIGURED");
    }
    logger.warn(
      { email, code, purpose, brand: BRAND_NAME },
      "[Email OTP Adapter] SMTP is not configured; logging OTP in development mode",
    );
    return;
  }

  const transporter = getTransporter();
  const { subject, text, html } = buildOtpEmailContent(code, purpose);

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to: email,
    subject,
    text,
    html,
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export type StoreJoinDecisionEmailInput =
  | {
      decision: "approved";
      email: string;
      storeName: string;
      ownerPhone: string;
      hasDefaultPassword: boolean;
    }
  | {
      decision: "rejected";
      email: string;
      storeName: string;
      reason: string;
    };

function buildStoreJoinDecisionEmailContent(input: StoreJoinDecisionEmailInput) {
  const safeStoreName = escapeHtml(input.storeName);

  if (input.decision === "approved") {
    const safePhone = escapeHtml(input.ownerPhone);
    const passwordNote = input.hasDefaultPassword
      ? "كلمة المرور المبدئية هي رقم هاتف المالك نفسها، ويُنصح بتغييرها فور تسجيل الدخول."
      : "يمكنك تسجيل الدخول باستخدام كلمة المرور التي اخترتها عند تقديم الطلب.";

    const subject = `تم قبول طلب انضمام متجرك - ${BRAND_NAME}`;
    const heading = "مبروك! تم قبول متجرك في أطلب إن";
    const description = `تمت الموافقة على طلب انضمام متجر «${input.storeName}» ويمكنك الآن تسجيل الدخول إلى لوحة تحكم المتجر.`;
    const text = `${heading}\n${description}\n\nرقم هاتف الدخول: ${input.ownerPhone}\n${passwordNote}`;
    const html = `<!doctype html>
<html lang="ar" dir="rtl">
  <body style="font-family: Arial, sans-serif; direction: rtl; text-align: right; background: #f7f7f7; padding: 24px;">
    <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 28px; border: 1px solid #e5e7eb;">
      <h2 style="margin: 0 0 12px; color: #111827;">${heading}</h2>
      <p style="margin: 0 0 16px; color: #374151; line-height: 1.7;">
        تمت الموافقة على طلب انضمام متجر <strong>${safeStoreName}</strong> ويمكنك الآن تسجيل الدخول إلى لوحة تحكم المتجر.
      </p>
      <div style="background: #f3f4f6; border-radius: 8px; padding: 14px 16px; margin: 0 0 16px; color: #111827; line-height: 1.8;">
        <div><strong>رقم هاتف الدخول:</strong> <span dir="ltr">${safePhone}</span></div>
        <div>${escapeHtml(passwordNote)}</div>
      </div>
      <p style="margin: 0; font-size: 13px; color: #6b7280;">مع تحيات فريق ${escapeHtml(BRAND_NAME)}</p>
    </div>
  </body>
</html>`;

    return { subject, text, html };
  }

  const safeReason = escapeHtml(input.reason);
  const subject = `تحديث بخصوص طلب انضمام متجرك - ${BRAND_NAME}`;
  const heading = "تعذر قبول طلب انضمام متجرك حالياً";
  const description = `نأسف لإبلاغك بأنه تعذر قبول طلب انضمام متجر «${input.storeName}» في الوقت الحالي.`;
  const text = `${heading}\n${description}\n\nالسبب: ${input.reason}\n\nيمكنك تعديل البيانات وإعادة التقديم لاحقاً.`;
  const html = `<!doctype html>
<html lang="ar" dir="rtl">
  <body style="font-family: Arial, sans-serif; direction: rtl; text-align: right; background: #f7f7f7; padding: 24px;">
    <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 28px; border: 1px solid #e5e7eb;">
      <h2 style="margin: 0 0 12px; color: #111827;">${heading}</h2>
      <p style="margin: 0 0 16px; color: #374151; line-height: 1.7;">
        نأسف لإبلاغك بأنه تعذر قبول طلب انضمام متجر <strong>${safeStoreName}</strong> في الوقت الحالي.
      </p>
      <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 14px 16px; margin: 0 0 16px; color: #991b1b; line-height: 1.7;">
        <strong>السبب:</strong> ${safeReason}
      </div>
      <p style="margin: 0; font-size: 13px; color: #6b7280;">يمكنك إعادة تقديم الطلب لاحقاً بعد استيفاء الملاحظات أعلاه. مع تحيات فريق ${escapeHtml(BRAND_NAME)}</p>
    </div>
  </body>
</html>`;

  return { subject, text, html };
}

/**
 * Best-effort notification email for store join request decisions (approved / rejected).
 * Never throws so missing SMTP settings or transient provider failures do not roll back admin decisions.
 */
export async function sendStoreJoinDecisionEmail(
  input: StoreJoinDecisionEmailInput,
): Promise<boolean> {
  if (!isEmailSenderConfigured()) {
    logger.warn(
      { email: input.email, decision: input.decision, storeName: input.storeName, brand: BRAND_NAME },
      "[Store Join Email Adapter] SMTP is not configured; decision email skipped",
    );
    return false;
  }

  try {
    const transporter = getTransporter();
    const { subject, text, html } = buildStoreJoinDecisionEmailContent(input);
    await transporter.sendMail({
      from: env.EMAIL_FROM,
      to: input.email,
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    logger.error(
      { err, email: input.email, decision: input.decision, storeName: input.storeName },
      "[Store Join Email Adapter] Failed to send decision email",
    );
    return false;
  }
}
