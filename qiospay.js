import crypto from 'node:crypto';

export function verifyQiospay(rawBody, header, secret) {
  if (!header || !secret) return null;

  const p = Object.fromEntries(
    String(header)
      .split(',')
      .map((s) => s.trim().split('='))
  );

  // Cek selisih waktu maksimal 10 menit (600 detik)
  if (!p.t || Math.abs(Date.now() / 1000 - Number(p.t)) > 600) {
    return null;
  }

  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${p.t}.${rawBody}`)
    .digest('hex');

  if (!p.v1 || mac.length !== p.v1.length) {
    return null;
  }

  if (!crypto.timingSafeEqual(Buffer.from(mac, 'utf8'), Buffer.from(p.v1, 'utf8'))) {
    return null;
  }

  return JSON.parse(rawBody);
}
