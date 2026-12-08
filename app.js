require('dotenv').config();
const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const { QiosPay, QiosPayError } = require('./qiospay-sdk');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

const transactions = new Map();

function extractQrData(obj) {
  if (!obj || typeof obj !== 'object') return null;

  const directKeys = [
    'qr_string', 'qris_string', 'qr_content', 'qr_code', 'qris',
    'qr_url', 'qris_url', 'qr_image', 'qris_image', 'payload'
  ];

  for (const key of directKeys) {
    if (typeof obj[key] === 'string' && obj[key].length > 15) {
      return obj[key];
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const found = extractQrData(val);
      if (found) return found;
    }
  }

  return null;
}

// 1. WEBHOOK CALLBACK
app.post('/api/qiospay/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.get('X-QiosPay-Signature');
    const secret = process.env.QIOSPAY_PRIVATE_KEY;

    const ev = QiosPay.verifyWebhook(req.body, signature, secret);
    const data = ev.data || {};
    const key = data.order_id || data.ref_id || data.id;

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

// 3. HALAMAN UTAMA & SEMUA SUB-ROUTE URL (/checkout/:orderId, /status/:orderId, /terima-kasih)
app.get(['/', '/terima-kasih', '/checkout/:orderId', '/status/:orderId'], (req, res) => {
  const paidList = Array.from(transactions.values())
    .filter((t) => t.status === 'paid')
    .reverse();

  res.render('index', {
    donations: paidList,
    initialOrderId: req.params.orderId || null,
    initialPath: req.path,
    initialState: req.query.state || null
  });
});

// 4. API BUAT INVOICE & QRIS
app.post('/api/checkout', async (req, res) => {
  try {
    if (!process.env.QIOSPAY_API_KEY) {
      return res.status(500).json({ error: 'API Key QiosPay belum diatur di server.' });
    }

    const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
    const total = Number(req.body.total);
    const orderId = `DONATE-${Date.now()}`;
    const nama = req.body.nama || 'Anonim';
    const pesan = req.body.pesan ? ` - ${req.body.pesan}` : '';

    if (!total || total < 1000) {
      return res.status(400).json({ error: 'Minimal donasi Rp 1.000.' });
    }

    const invoice = await qiospay.createInvoice({
      amount: total,
      order_id: orderId,
      keterangan: `Donasi dari ${nama}${pesan}`
    });

    let qrData = extractQrData(invoice);

    if (!qrData && invoice.id) {
      const detail = await qiospay.getInvoice(invoice.id).catch(() => null);
      if (detail) {
        qrData = extractQrData(detail);
      }
    }

    let qrImage = null;
    if (qrData) {
      if (qrData.startsWith('http://') || qrData.startsWith('https://') || qrData.startsWith('data:image')) {
        qrImage = qrData;
      } else {
        qrImage = await QRCode.toDataURL(qrData, { width: 340, margin: 2 });
      }
    }

    const expiredAt = invoice.expired_at || new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const finalAmount = invoice.total_amount || invoice.amount || total;

    const txData = {
      id: invoice.id,
      order_id: orderId,
      nama,
      pesan: req.body.pesan || '',
      amount: finalAmount,
      status: 'pending',
      qr_image: qrImage,
      pay_url: invoice.pay_url,
      expired_at: expiredAt
    };

    transactions.set(orderId, txData);
    res.json(txData);
  } catch (err) {
    console.error('Checkout error:', err);
    const msg = err instanceof QiosPayError ? err.message : 'Gagal membuat tagihan.';
    res.status(err.status || 500).json({ error: msg });
  }
});

// 5. API CEK STATUS & DETAIL TRANSAKSI
app.get('/api/status/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    let local = transactions.get(orderId);

    // Jika diakses langsung lewat URL /checkout/:orderId atau /status/:orderId
    if (!local && process.env.QIOSPAY_API_KEY) {
      const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
      const remote = await qiospay.getInvoice(orderId).catch(() => null);
      if (remote) {
        let qrData = extractQrData(remote);
        let qrImage = null;
        if (qrData) {
          qrImage = (qrData.startsWith('http') || qrData.startsWith('data:image'))
            ? qrData
            : await QRCode.toDataURL(qrData, { width: 340, margin: 2 });
        }
        local = {
          id: remote.id,
          order_id: remote.order_id || orderId,
          amount: remote.total_amount || remote.amount || 0,
          status: remote.status || 'pending',
          qr_image: qrImage,
          pay_url: remote.pay_url,
          expired_at: remote.expired_at || new Date(Date.now() + 10 * 60 * 1000).toISOString()
        };
        transactions.set(orderId, local);
      }
    }

    if (!local) {
      return res.status(404).json({ status: 'not_found' });
    }

    if (local.status === 'pending' && process.env.QIOSPAY_API_KEY) {
      const qiospay = new QiosPay(process.env.QIOSPAY_API_KEY);
      const remote = await qiospay.getInvoice(local.id || orderId).catch(() => null);
      if (remote && remote.status && remote.status !== 'pending') {
        local.status = remote.status;
        local.updated_at = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        transactions.set(orderId, local);
      }
    }

    res.json(local);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. API BATALKAN TRANSAKSI
app.post('/api/cancel/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const local = transactions.get(orderId);
    if (!local) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });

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
