// Doctor Platform — Gmail login-code sender (Google Apps Script)
//
// Why: Railway Trial/Hobby block SMTP, so Gmail "App password" sending times out there.
// This script runs in YOUR Google account and sends from your Gmail over HTTPS instead.
// Limit: about 100 emails per day on a free Gmail account (1,500 on Google Workspace).
//
// Setup (the admin dashboard shows the same steps, with the secret already filled in):
//  1. Admin → Settings → Integrations → Email → "Generate secret", copy the script shown there.
//  2. https://script.google.com → New project → paste → Save.
//  3. Select the function "authorize" → ▶ Run → allow access (Advanced → Go to project, if warned).
//  4. Deploy → New deployment → type "Web app" → Execute as: Me → Who has access: Anyone → Deploy.
//  5. Copy the Web app URL (…/exec) into the dashboard → Save → Send test email.
const SECRET = 'PASTE-THE-SECRET-FROM-THE-ADMIN-DASHBOARD';

function doPost(e) {
  const reply = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  try {
    const b = JSON.parse(e.postData.contents);
    if (b.secret !== SECRET) return reply({ ok: false, error: 'Wrong secret — copy the script again from the dashboard' });
    if (b.action === 'ping') {
      return reply({ ok: true, quota: MailApp.getRemainingDailyQuota(), email: Session.getEffectiveUser().getEmail() });
    }
    if (b.action === 'send') {
      MailApp.sendEmail({ to: b.to, subject: b.subject, body: b.text, htmlBody: b.html, name: b.fromName });
      return reply({ ok: true, quota: MailApp.getRemainingDailyQuota() });
    }
    return reply({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return reply({ ok: false, error: String(err) });
  }
}

// Run this once from the editor (▶ Run) to grant permission to send email.
function authorize() {
  Logger.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
}
