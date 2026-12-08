import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyQiospay } from './qiospay.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// Penyimpanan sementara daftar donasi yang sudah lunas (idempoten)
const paidInvoices = new Map();

async function markPaid(refId, amount) {
  if (paidInvoices.has(refId)) return; // Cegah proses ganda jika webhook terkirim ulang
  paidInvoices.set(refId, {
    ref_id: refId,
    amount: amount,
    paid_at: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
  });
}

// 1. WEBHOOK QIOSPAY (Wajib pakai express.raw SEBELUM express.json)
app.post('/qiospay/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const isSandbox = req.get('X-QiosPay-Mode') === 'sandbox';
    const secret = isSandbox
      ? process.env.QIOSPAY_SANDBOX_SECRET
      : process.env.QIOSPAY_PRIVATE_KEY;

    const ev = verifyQiospay(
      req.body.toString('utf8'),
      req.get('X-QiosPay-Signature'),
      secret
    );

    if (!ev) return res.sendStatus(400);

    if (ev.event === 'invoice.paid') {
      await markPaid(ev.data.ref_id, ev.data.amount);
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Callback error:', err);
    res.sendStatus(500);
  }
});

// 2. PARSER JSON
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 3. HALAMAN UTAMA
app.get('/', (req, res) => {
  const donations = Array.from(paidInvoices.values()).reverse();
  res.render('index', { donations });
});

// 4. CHECKOUT QIOSPAY
app.post('/checkout', async (req, res) => {
  try {
    const total = Number(req.body.total);
    const orderId = req.body.orderId || `DONATE-${Date.now()}`;
    const nama = req.body.nama || 'Anonim';
    const pesan = req.body.pesan ? ` - ${req.body.pesan}` : '';

    if (!total || total < 1000) {
      return res.status(400).json({ error: 'Minimal donasi Rp 1.000' });
    }

    const r = await fetch('https://my.qiospay.com/v1/invoices', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.QIOSPAY_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: total,
        order_id: orderId,
        keterangan: `Donasi dari ${nama}${pesan}`
      })
    });

    const json = await r.json();

    if (!r.ok || !json?.data?.pay_url) {
      return res.status(400).json({
        error: json?.message || 'Gagal membuat invoice di QiosPay'
      });
    }

    res.json({ pay_url: json.data.pay_url });
  } catch (err) {
    console.error('Checkout error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server' });
  }
});

// Jalankan lokal jika bukan di Vercel
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Server jalan di http://localhost:${PORT}`);
  });
}

export default app;
