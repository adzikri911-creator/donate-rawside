require('dotenv').config();
const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const { QiosPay, QiosPayError } = require('./qiospay-sdk');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// Penyimpanan status transaksi (idempoten)
const transactions = new Map();

// 1. WEBHOOK CALLBACK (Wajib express.raw SEBELUM express.json)
app.post('/api/qiospay/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.get('X-QiosPay-Signature');
    const secret = process.env.QIOSPAY_PRIVATE_KEY;

    const ev = QiosPay.verifyWebhook(req.body, signature, secret);
    const data = ev.data || {};
    const key = data.order_id || data.ref_id || data.id;

    // Mapping status dari event QiosPay (paid / expired / cancelled)
    let status = 'pending';
    if (ev.event === 'invoice.paid' || data.status === 'paid') status = 'paid';
    else if (ev.event === 'invoice.expired' || data.status === 'expired') status = 'expired';
    else if (ev.event === 'invoice.cancelled' || data.status === 'cancelled') status = 'cancelled';

    if (key) {
      const existing = transactions.get(key) || {};
      transactions.set(key, {
        ...existing,
        id: data.id || existing.id,
        order_id: data.order_id || existing.order_id || key,
        ref_id: data.ref_id || existing.ref_id,
        amount: data.amount || existing.amount,
        status,
        updated_at: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
      });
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

// 3. HALAMAN UTAMA & RETURN URL (/terima-kasih)
app.get(['/', '/terima-kasih'], (req, res) => {
  const paidList = Array.from(transactions.values())
    .filter((t) => t.status === 'paid')
    .reverse();

  // Jika user diarahkan dari Return URL QiosPay
  const isReturn = req.path === '/terima-kasih';
  res.render('index', { donations: paidList, isReturn });
});

// 4. BUAT INVOICE & RENDER QRIS CUSTOM
app.post('/checkout', async (req, res) => {
  try {
    if (!process.env.QIOSPAY_API_KEY) {
      return res.status(500).json({ error: 'QIOSPAY_API_KEY belum terpasang di Environment Variables!' });
    }

    const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
    const total = Number(req.body.total);
    const orderId = `DONATE-${Date.now()}`;
    const nama = req.body.nama || 'Anonim';
    const pesan = req.body.pesan ? ` - ${req.body.pesan}` : '';

    if (!total || total < 1000) {
      return res.status(400).json({ error: 'Minimal donasi Rp 1.000' });
    }

    const invoice = await qiospay.createInvoice({
      amount: total,
      order_id: orderId,
      keterangan: `Donasi dari ${nama}${pesan}`
    });

    // Ubah string QRIS menjadi gambar Data URL jika tersedia dari API QiosPay
    let qrImage = invoice.qr_url || invoice.qris_url || null;
    const rawQrString = invoice.qr_string || invoice.qris_string || invoice.qr_content;
    if (!qrImage && rawQrString) {
      qrImage = await QRCode.toDataURL(rawQrString, { width: 320, margin: 2 });
    }

    // Simpan ke memori untuk pelacakan status real-time
    transactions.set(orderId, {
      id: invoice.id,
      order_id: orderId,
      nama,
      pesan: req.body.pesan || '',
      amount: invoice.total_amount || invoice.amount || total,
      status: 'pending',
      pay_url: invoice.pay_url,
      expired_at: invoice.expired_at || new Date(Date.now() + 15 * 60 * 1000).toISOString()
    });

    res.json({
      order_id: orderId,
      invoice_id: invoice.id,
      amount: invoice.total_amount || invoice.amount || total,
      qr_image: qrImage,
      pay_url: invoice.pay_url,
      expired_at: invoice.expired_at || new Date(Date.now() + 15 * 60 * 1000).toISOString()
    });
  } catch (err) {
    console.error('Checkout error:', err);
    const msg = err instanceof QiosPayError ? `[${err.code}] ${err.message}` : err.message;
    res.status(err.status || 500).json({ error: msg });
  }
});

// 5. CEK STATUS TRANSAKSI REAL-TIME (Polling + Sinkronisasi API QiosPay)
app.get('/api/status/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const local = transactions.get(orderId);

    if (!local) {
      return res.status(404).json({ status: 'not_found' });
    }

    // Jika masih pending, cek langsung ke QiosPay via getInvoice agar akurat di Serverless Vercel
    if (local.status === 'pending' && process.env.QIOSPAY_API_KEY) {
      const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
      const remote = await qiospay.getInvoice(local.id || orderId).catch(() => null);
      if (remote && remote.status && remote.status !== 'pending') {
        local.status = remote.status; // 'paid' | 'expired' | 'cancelled'
        local.updated_at = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        transactions.set(orderId, local);
      }
    }

    res.json(local);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. BATALKAN TRANSAKSI
app.post('/api/cancel/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const local = transactions.get(orderId);
    if (!local) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });

    if (process.env.QIOSPAY_API_KEY && local.id) {
      const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
      await qiospay.cancelInvoice(local.id).catch(() => null);
    }

    local.status = 'cancelled';
    transactions.set(orderId, local);
    res.json({ status: 'cancelled' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server jalan di http://localhost:${PORT}`);
  });
}

module.exports = app;
