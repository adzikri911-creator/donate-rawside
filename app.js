require('dotenv').config();
const express = require('express');
const path = require('path');
const { QiosPay, QiosPayError } = require('./qiospay-sdk');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// Simpan daftar donasi yang sudah lunas
const paidDonations = new Map();

// 1. WEBHOOK CALLBACK (Wajib express.raw SEBELUM express.json)
app.post('/qiospay/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.get('X-QiosPay-Signature');
    const secret = process.env.QIOSPAY_PRIVATE_KEY;

    // Verifikasi otomatis memakai fungsi bawaan SDK
    const ev = QiosPay.verifyWebhook(req.body, signature, secret);

    if (ev.event === 'invoice.paid') {
      const refId = ev.data.ref_id;
      if (!paidDonations.has(refId)) {
        paidDonations.set(refId, {
          ref_id: refId,
          amount: ev.data.amount,
          paid_at: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
        });
      }
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err.message);
    res.status(err.status || 400).send(err.message);
  }
});

// 2. PARSER JSON & FORM
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 3. HALAMAN UTAMA
app.get('/', (req, res) => {
  const donations = Array.from(paidDonations.values()).reverse();
  res.render('index', { donations });
});

// 4. CHECKOUT (Membuat Invoice QRIS via QiosPay SDK)
app.post('/checkout', async (req, res) => {
  try {
    if (!process.env.QIOSPAY_API_KEY) {
      return res.status(500).json({ error: 'QIOSPAY_API_KEY belum dipasang di Environment Variables!' });
    }

    const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
    const total = Number(req.body.total);
    const orderId = req.body.orderId || `DONATE-${Date.now()}`;
    const nama = req.body.nama || 'Anonim';
    const pesan = req.body.pesan ? ` - ${req.body.pesan}` : '';

    if (!total || total < 1000) {
      return res.status(400).json({ error: 'Minimal donasi Rp 1.000' });
    }

    // Panggil method createInvoice dari SDK resmi
    const invoice = await qiospay.createInvoice({
      amount: total,
      order_id: orderId,
      keterangan: `Donasi dari ${nama}${pesan}`
    });

    // Kembalikan URL pembayaran / data QRIS dari QiosPay
    res.json({
      pay_url: invoice.pay_url,
      invoice
    });
  } catch (err) {
    console.error('Checkout error:', err);
    const msg = err instanceof QiosPayError
      ? `[${err.code}] ${err.message}`
      : err.message;
    res.status(err.status || 500).json({ error: msg });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server jalan di http://localhost:${PORT}`);
  });
}

module.exports = app;
