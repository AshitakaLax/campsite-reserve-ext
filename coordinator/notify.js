import { execFile } from 'node:child_process';

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

export async function notify(config, title, message, log = () => {}) {
  log({ event: 'NOTIFY', title, message });
  const ignore = () => {};
  if (config.checkout.cart_only.sound_alert) process.stdout.write('\u0007\u0007\u0007');
  if (process.platform === 'darwin') {
    execFile('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`], ignore);
  } else if (process.platform === 'win32') {
    execFile('powershell', ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).Popup(${psQuote(message)}, 30, ${psQuote(title)})`], ignore);
  } else {
    execFile('notify-send', ['-u', 'critical', title, message], ignore);
  }
  const url = config.checkout.cart_only.webhook_url;
  if (url) {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, message, text: `${title}: ${message}` }),
      signal: AbortSignal.timeout(5000),
    }).catch((e) => log({ event: 'WEBHOOK_FAILED', error: e.message }));
  }
}
