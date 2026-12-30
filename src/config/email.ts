import dotenv from "dotenv";
import nodemailer from "nodemailer";
dotenv.config();

// The "Login Now" button in the credentials email pointed at
// https://yourapp.com/login - a placeholder that shipped unreplaced, so
// every new account received a dead link. Resolved at send time (not at
// module load) so a late-loading env is still picked up.
//
// FRONTEND_URL is the same value the CORS allowlist uses and may be a
// comma-separated list, so take the first entry. APP_LOGIN_URL overrides it
// outright when the login page is not simply <frontend>/login. The final
// fallback is the real production site rather than localhost: an unset
// FRONTEND_URL on a server would otherwise mail out a localhost link.
export const getLoginUrl = (): string => {
  const explicit = (process.env.APP_LOGIN_URL || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const first = (process.env.FRONTEND_URL || "").split(",")[0].trim().replace(/\/+$/, "");
  if (first) return first + "/login";

  return "https://salesvera.com/login";
};

// const transporter = nodemailer.createTransport({
//   host: "live.smtp.mailtrap.io",  // ✅ correct host
//   port: 587,                      // ✅ use 587 (TLS) instead of 465
//   auth: {
//     user: "smtp@mailtrap.io",
//     pass: "5beeb9123be33e0b3dfb185e46856e07", // API token from Mailtrap
//   },
// });
// ✅ Use Brevo (Sendinblue) for better reliability on DigitalOcean
const transporter = nodemailer.createTransport({
  host: "smtp-relay.brevo.com",
  port: 2525,
  auth: {
    user: process.env.BREVO_USER,
    pass: process.env.BREVO_PASS,
  },
});

export const sendEmail = async (
  subject: string,
  password: string,
  email: string,
  firstName: string,
  lastName: string
) => {
  try {
    // A missing last name must not print as "null" in the email.
    const fullName = [firstName, lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ");

    const response = await transporter.sendMail({
      from: `"Support Team 👨‍💻" <${process.env.EMAIL_FROM || "salesvera@dovetailsolutions.in"}>`,
      to: email,
      subject,
      text: `Hello ${fullName},

Your registration was successful 🎉

Here are your login details:
Email: ${email}
Password: ${password}

Log in here: ${getLoginUrl()}

Please change your password after your first login for security.

Best regards,  
Support Team
      `,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
          <h2 style="color: #4CAF50;">🎉 Registration Successful!</h2>
          <p>Hello <b>${fullName}</b>,</p>
          <p>We’re excited to have you on board. Your account has been created successfully. Below are your login details:</p>
          
          <div style="background:#f9f9f9; padding:12px; border-radius:8px; margin:15px 0; border:1px solid #ddd;">
            <p><b>Email:</b> ${email}</p>
            <p><b>Password:</b> ${password}</p>
          </div>

          <p>🔐 <b>Security Tip:</b> For your safety, please change your password after your first login.</p>
          <p>👉 You can log in anytime to explore our services and manage your account.</p>

          <div style="margin:20px 0;">
            <a href="${getLoginUrl()}" 
               style="background:#4CAF50; color:#fff; padding:10px 18px; text-decoration:none; border-radius:5px; font-weight:bold;">
               Login Now
            </a>
          </div>

          <p>If you have any questions, feel free to reply to this email or reach our support team.</p>
          
          <p style="margin-top:25px;">Best regards,<br><b>Support Team 👨‍💻</b></p>
        </div>
      `,
    });

   
    return response;
  } catch (error) {
    console.error("❌ Mail error:", error);
    throw error;
  }
};


export const sendMultipleMail = async (companies: any[]) => {
  try {
    if (companies.length === 0) {
      console.log("No companies to send email");
      return;
    }

    // Build HTML template
    const htmlMessage = `
      <h2>Companies with Lead Count ≤ 5</h2>
      <p>The following companies have low leads and need attention:</p>
      <table border="1" cellpadding="8" cellspacing="0" style="border-collapse: collapse;">
        <thead>
          <tr>
            <th>#</th>
            <th>Company Name</th>
            <th>Lead Count</th>
            <th>Company Email</th>
            <th>Company Phone</th>
            <th>User Name</th>
            <th>User Email</th>
            <th>User Phone</th>
          </tr>
        </thead>
        <tbody>
          ${companies
        .map(
          (c, index) => `
            <tr>
              <td>${index + 1}</td>
              <td>${c.company_name}</td>
              <td>${c.lead_count}</td>
              <td>${c.company_email || "N/A"}</td>
              <td>${c.phone || "N/A"}</td>
              <td>${c.user?.first_name || ""} ${c.user?.last_name || ""}</td>
              <td>${c.user?.email || "N/A"}</td>
              <td>${c.user?.phone_number || "N/A"}</td>
            </tr>
          `
        )
        .join("")}
        </tbody>
      </table>
      <p>Regards,<br/>Support Team 👨‍💻</p>
    `;

    // Send email using your existing transporter
    const response = await transporter.sendMail({
      from: '"Support Team 👨‍💻" <vishudovetail@gmail.com>',
      to: "sumeetkumar.841@gmail.com",
      subject: "Companies with Low Leads (≤ 5)",
      html: htmlMessage,
    });
  } catch (error) {
    console.error("❌ Error sending email:", error);
  }
};



// ✅ Public "Contact Us" landing-page form — notifies a super_admin by email
export const sendContactQueryEmail = async (
  toEmail: string,
  query: { name: string; email: string; companyName?: string | null; subject: string; message: string }
) => {
  try {
    const response = await transporter.sendMail({
      from: `"Salesvera Website 🌐" <${process.env.EMAIL_FROM || "salesvera@dovetailsolutions.in"}>`,
      to: toEmail,
      replyTo: query.email,
      subject: `New Contact Query: ${query.subject}`,
      text: `New query submitted on the Salesvera website.

Name: ${query.name}
Email: ${query.email}
Company: ${query.companyName || "N/A"}
Subject: ${query.subject}

Message:
${query.message}
`,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
          <h2 style="color: #0073EB;">New Contact Query</h2>
          <p>A new query was submitted on the Salesvera website.</p>
          <div style="background:#f9f9f9; padding:12px; border-radius:8px; margin:15px 0; border:1px solid #ddd;">
            <p><b>Name:</b> ${query.name}</p>
            <p><b>Email:</b> ${query.email}</p>
            <p><b>Company:</b> ${query.companyName || "N/A"}</p>
            <p><b>Subject:</b> ${query.subject}</p>
          </div>
          <p><b>Message:</b></p>
          <p style="white-space: pre-wrap;">${query.message}</p>
        </div>
      `,
    });

    return response;
  } catch (error) {
    console.error("❌ Contact query email error:", error);
    throw error;
  }
};

// utils/generatePassword.ts
export const generatePassword = (): string => {
  const chars =
    "0123456789";
  let password = "";
  for (let i = 0; i < 8; i++) {
    const randomIndex = Math.floor(Math.random() * chars.length);
    password += chars[randomIndex];
  }
  return password;
};// ✅ Forgot Password OTP Email
// "06 Dec 2026, 11:19 AM IST" — always India time, whatever the server's
// own timezone, so the times in the mail match the reader's clock.
export const formatIST = (d: Date): string =>
  `${new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  })
    .format(d)
    .replace(/\b(am|pm)\b/, (m) => m.toUpperCase())} IST`;

export const forgotpassword = async (
  subject: string,
  otp: string,
  email: string,
  // When the OTP stops working (the value saved on the user). Defaults to
  // 10 minutes from now for any caller that doesn't pass it.
  expiresAt?: Date | null
) => {
  const requestedAt = new Date();
  const validUntil = expiresAt ? new Date(expiresAt) : new Date(requestedAt.getTime() + 10 * 60 * 1000);
  const minutes = Math.max(1, Math.round((validUntil.getTime() - requestedAt.getTime()) / 60000));
  const requestedText = formatIST(requestedAt);
  const validText = formatIST(validUntil);
  try {
    const response = await transporter.sendMail({
      from: `"Support Team 👨‍💻" <${process.env.EMAIL_FROM || "salesvera@dovetailsolutions.in"}>`,
      to: email,
      subject,
      text: `Your OTP for password reset is: ${otp}. Requested at ${requestedText}. Valid for ${minutes} minutes, until ${validText}.`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #333;">
          <h2 style="color:#4CAF50;">Password Reset OTP</h2>
          <p>You requested a password reset. Please use the following One-Time Password (OTP):</p>

          <div style="background:#f4f4f4; padding:15px; border-radius:6px; text-align:center;">
            <h1 style="letter-spacing:5px; color:#4CAF50;">${otp}</h1>
          </div>

          <table style="margin:14px 0; font-size:14px; color:#333;">
            <tr><td style="padding:2px 12px 2px 0; color:#666;">Requested at</td><td><b>${requestedText}</b></td></tr>
            <tr><td style="padding:2px 12px 2px 0; color:#666;">Valid until</td><td><b>${validText}</b></td></tr>
          </table>

          <p>This OTP is valid for <b>${minutes} minutes</b>. If you did not request this, please ignore this email.</p>
          
          <p style="margin-top:25px;">Best regards,<br><b>Support Team 👨‍💻</b></p>
        </div>
      `,
    });


    return response;
  } catch (error) {
    console.error("❌ OTP error:", error);
    throw error;
  }
};
