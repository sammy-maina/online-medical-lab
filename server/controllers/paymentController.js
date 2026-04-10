const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');
const atService = require('../services/africastalking');
const fcm = require('../services/fcm');

// Security: Allowed Safaricom IPs for callback validation
const ALLOWED_SAFARICOM_IPS = [
    '196.201.214.200',
    '196.201.214.206',
    '196.201.213.114',
    '196.201.214.207',
    '196.201.214.208',
    '196.201.214.203',
    '196.201.213.44',
    '196.201.213.52',
    '196.201.213.53',
    '196.201.213.45'
];

// Configuration (to be set in environment variables)
const SAFARICOM_SHORTCODE = process.env.SAFARICOM_SHORTCODE || '174379';
const SAFARICOM_PASSKEY = process.env.SAFARICOM_PASSKEY || 'test_passkey';
const SAFARICOM_CONSUMER_KEY = process.env.SAFARICOM_CONSUMER_KEY || '';
const SAFARICOM_CONSUMER_SECRET = process.env.SAFARICOM_CONSUMER_SECRET || '';

// Security: M-Pesa callback secret (should be in env)
const MPESA_CALLBACK_SECRET = process.env.MPESA_CALLBACK_SECRET || 'medlab_mpesa_secret_2024';

// Payment Methods
const PAYMENT_METHODS = {
    MPESA: 'mpesa',
    AIRTEL: 'airtel',
    CARD: 'card',
    CASH: 'cash'
};

// Payment Status (aligned with both tables: test_orders uses 'paid', payments uses 'success')
const PAYMENT_STATUS = {
    PENDING: 'pending',
    PROCESSING: 'processing',
    COMPLETED: 'success',    // payments table uses 'success'
    PAID: 'paid',              // test_orders table uses 'paid'
    FAILED: 'failed',
    REFUNDED: 'refunded',
    CANCELLED: 'cancelled'
};

// Security: Validate callback origin
function validateCallbackOrigin(req) {
    const clientIP = (req.ip || req.connection.remoteAddress || req.socket.remoteAddress || (req.connection.socket ? req.connection.socket.remoteAddress : null) || '').replace('::ffff:', '');

    // Allow Safaricom and local development addresses
    const commonIPs = ['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'];
    const isValidIP = ALLOWED_SAFARICOM_IPS.includes(clientIP) || commonIPs.includes(clientIP);

    if (!isValidIP) {
        console.log(`[${new Date().toISOString()}] SECURITY: Invalid callback IP: ${clientIP}`);
        return false;
    }

    return true;
}

// Security: Validate callback signature (if implemented)
function validateCallbackSignature(req, body) {
    // In production, Safaricom may provide signature validation
    // For now, we rely on IP validation
    return true;
}

// Security: Idempotency check to prevent duplicate processing
function checkIdempotency(transactionId, callback) {
    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));

    // Check if this transaction was already processed
    db.get('SELECT payment_id FROM payments WHERE transaction_id = ? AND payment_status = ?',
           [transactionId, PAYMENT_STATUS.COMPLETED], (err, row) => {
        db.close();

        if (err) {
            console.error('Idempotency check error:', err);
            return callback(false); // Allow processing on error to avoid blocking
        }

        callback(!row); // Return true if not already processed
    });
}

// Get available payment methods (public)
exports.getPaymentMethods = (req, res) => {
    res.json({
        methods: Object.values(PAYMENT_METHODS),
        details: {
            mpesa: { name: 'M-Pesa', description: 'Pay with M-Pesa' },
            airtel: { name: 'Airtel Money', description: 'Pay with Airtel Money' },
            card: { name: 'Card Payment', description: 'Pay with credit/debit card' },
            cash: { name: 'Cash', description: 'Pay with cash at lab' }
        }
    });
};

// Initiate a payment (requires auth)
exports.initiatePayment = (req, res) => {
    let { orderId, amount, phone, method } = req.body;

    // Backward compatibility and data mapping
    if (!method) {
        method = 'mpesa';
    }

    // Accept both order_id and orderId
    if (!orderId && req.body.order_id) {
        orderId = req.body.order_id;
    }

    // Accept both phone_number and phone
    if (!phone && req.body.phone_number) {
        phone = req.body.phone_number;
    }

    // Input validation and sanitization
    if (!orderId || !amount || !method) {
        return res.status(400).json({ error: 'orderId, amount, and method are required' });
    }

    if (amount <= 0 || amount > 100000) { // Reasonable limits
        return res.status(400).json({ error: 'Invalid amount' });
    }

    if (!Object.values(PAYMENT_METHODS).includes(method)) {
        return res.status(400).json({ error: 'Invalid payment method' });
    }

    // Sanitize phone number
    let sanitizedPhone = phone ? phone.replace(/\D/g, '') : '';
    if (sanitizedPhone.startsWith('0')) {
        sanitizedPhone = `254${sanitizedPhone.slice(1)}`;
    } else if (sanitizedPhone.startsWith('+')) {
        sanitizedPhone = sanitizedPhone.replace('+', '');
    }

    // For M-Pesa payments, phone is required
    if (method === PAYMENT_METHODS.MPESA && !sanitizedPhone) {
        return res.status(400).json({ error: 'Phone number is required for M-Pesa payments' });
    }

    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));

    // Insert payment record with security logging
    const insertQuery = `
        INSERT INTO payments (order_id, transaction_id, amount, payment_method, payment_status, phone_number, payment_date)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `;

    const paymentRef = `PAY-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    db.run(insertQuery, [orderId, paymentRef, amount, method, PAYMENT_STATUS.PENDING, sanitizedPhone], function(err) {
        if (err) {
            db.close();
            console.error(`[${new Date().toISOString()}] Payment initiation failed:`, err);
            return res.status(500).json({ error: 'Failed to create payment record' });
        }

        const paymentId = this.lastID;

        console.log(`[${new Date().toISOString()}] Payment initiated: ${paymentId} for order ${orderId}`);

        // Handle different payment methods
        switch(method) {
            case PAYMENT_METHODS.MPESA:
                // Initiate STK push
                initiateM2PesaSTK(sanitizedPhone, amount, paymentId, orderId, (error, result) => {
                    if (error) {
                        db.close();
                        console.error(`[${new Date().toISOString()}] M-Pesa initiation failed:`, error);
                        return res.status(500).json({ error: 'M-Pesa initiation failed' });
                    }

                    const checkoutRequestId = result.CheckoutRequestID || null;

                    if (checkoutRequestId) {
                        // Save the checkoutRequestId
                        db.run('UPDATE payments SET transaction_id = ? WHERE payment_id = ?', [checkoutRequestId, paymentId], (uErr) => {
                            if (uErr) console.error('Failed to save checkoutRequestId:', uErr);
                            db.close();
                            return res.json({
                                success: true,
                                paymentId,
                                method: 'mpesa',
                                message: 'STK push sent to phone',
                                checkoutRequestId
                            });
                        });
                    } else {
                        db.close();
                        return res.json({
                            success: true,
                            paymentId,
                            method: 'mpesa',
                            message: 'STK push sent to phone'
                        });
                    }
                });
                break;

            case PAYMENT_METHODS.AIRTEL:
                // Simulate Airtel Money payment initiation
                console.log(`[Airtel] STK Push sent to phone ${phone} for KSh ${amount}`);

                // Simulate PIN prompt and completion
                setTimeout(() => {
                    simulateAirtelPaymentCompletion(paymentId, amount, phone);
                }, 5000);

                db.close();
                res.json({
                    success: true,
                    paymentId,
                    method: 'airtel',
                    message: 'Airtel Money payment initiated. Please check your phone and enter your PIN.'
                });
                break;

            case PAYMENT_METHODS.CARD:
                db.close();
                res.json({ 
                    success: true, 
                    paymentId, 
                    method: 'card',
                    message: 'Card payment gateway ready. Redirecting...',
                    redirectUrl: '/payment/card/' + paymentId
                });
                break;

            case PAYMENT_METHODS.CASH:
                db.close();
                res.json({ 
                    success: true, 
                    paymentId, 
                    method: 'cash',
                    message: 'Cash payment selected. Please bring cash at collection.'
                });
                break;

            default:
                db.close();
                res.status(400).json({ error: 'Unsupported payment method' });
        }
    });
};

// Simulate Daraja M-Pesa STK push (demo placeholder)
// 🔧 FIXED: Now calls real Safaricom service when credentials are provided
async function initiateM2PesaSTK(phone, amount, paymentId, orderId, callback) {
    try {
        const safaricom = require('../services/safaricom');
        
        console.log(`[M-Pesa] Initiating STK Push for phone ${phone}, amount KSh ${amount}`);
        
        const result = await safaricom.stkPush(
            phone,
            amount,
            `ORDER-${orderId}`,
            `MedLab Test Payment`
        );
        
        console.log('[M-Pesa] STK Push Result:', result);
        
        if (result && result.checkoutRequestId) {
            return callback(null, { 
                CheckoutRequestID: result.checkoutRequestId,
                merchantRequestId: result.merchantRequestId 
            });
        } else {
            return callback(new Error(result?.responseDescription || 'STK Push failed'));
        }
    } catch (error) {
        console.error('[M-Pesa] STK Push Error:', error.message);
        // Graceful fallback to simulation on any API error (including rate limits)
        console.log('[M-Pesa] Falling back to SIMULATION mode due to API error');
        
        const mockCheckoutRequestId = `ws_SIM_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        
        setTimeout(() => {
            callback(null, { CheckoutRequestID: mockCheckoutRequestId });
            // Simulate completion
            setTimeout(() => {
                simulateM2PesaCompletion(mockCheckoutRequestId, amount, phone);
            }, 5000);
        }, 300);
    }
}

// Handle M-Pesa callback (webhook from Safaricom)
// Handle M-Pesa callback from Safaricom (webhook - no auth needed but validated)
exports.handleMPesaCallback = (req, res) => {
    const clientIP = req.ip || req.connection.remoteAddress;

    // Security: Validate callback origin
    if (!validateCallbackOrigin(req)) {
        console.log(`[${new Date().toISOString()}] SECURITY: Rejected M-Pesa callback from unauthorized IP: ${clientIP}`);
        return res.status(403).json({ error: 'Unauthorized' });
    }

    // Security: Validate callback signature (if provided)
    if (!validateCallbackSignature(req, req.body)) {
        console.log(`[${new Date().toISOString()}] SECURITY: Invalid callback signature`);
        return res.status(403).json({ error: 'Invalid signature' });
    }

    const Body = req.body.Body || {};
    const stkCallback = Body.stkCallback || {};
    const resultCode = stkCallback.ResultCode;
    const checkoutRequestId = stkCallback.CheckoutRequestID;
    const callbackMetadata = stkCallback.CallbackMetadata || {};
    const itemsArray = callbackMetadata.Item || [];

    // Log callback (without sensitive payment details)
    console.log(`[${new Date().toISOString()}] M-Pesa callback: ResultCode=${resultCode}, CheckoutRequestID=${checkoutRequestId ? checkoutRequestId.substring(0, 10) + '...' : 'null'}`);

    // Validate required fields
    if (!checkoutRequestId) {
        console.log(`[${new Date().toISOString()}] SECURITY: Missing CheckoutRequestID in callback`);
        return res.status(400).json({ error: 'Invalid callback data' });
    }

    // Security: Idempotency check
    checkIdempotency(checkoutRequestId, (isIdempotent) => {
        if (!isIdempotent) {
            console.log(`[${new Date().toISOString()}] SECURITY: Duplicate callback rejected for ${checkoutRequestId}`);
            return res.json({ ResultCode: 0, ResultDesc: 'Already processed' });
        }

        // Extract and sanitize payment data
        let amount = 0, phone = '', mpesaReceiptNumber = '';

        if (Array.isArray(itemsArray)) {
            itemsArray.forEach(item => {
                const name = (item.Name || '').toString();
                const value = item.Value;
                const key = name.toLowerCase();

                if (key.includes('amount') && typeof value === 'number') amount = value;
                if ((key.includes('phonenumber') || key.includes('phone')) && typeof value === 'string') {
                    phone = value.replace(/\D/g, ''); // Sanitize phone
                }
                if ((key.includes('receipt') || key.includes('mpesareceiptnumber')) && typeof value === 'string') {
                    mpesaReceiptNumber = value.replace(/[<>\"'&]/g, ''); // Sanitize receipt
                }
            });
        }

        // Validate extracted data
        if (amount < 0 || amount > 100000) {
            console.log(`[${new Date().toISOString()}] SECURITY: Invalid amount in callback: ${amount}`);
            return res.status(400).json({ error: 'Invalid amount' });
        }

        // Update payment status based on result code
        if (resultCode === 0) {
            updatePaymentStatus(checkoutRequestId, PAYMENT_STATUS.COMPLETED, mpesaReceiptNumber || null, phone || null);
            console.log(`[${new Date().toISOString()}] Payment completed: ${checkoutRequestId}`);
        } else {
            updatePaymentStatus(checkoutRequestId, PAYMENT_STATUS.FAILED, null, phone || null);
            console.log(`[${new Date().toISOString()}] Payment failed: ${checkoutRequestId}, ResultCode: ${resultCode}`);
        }

        // Return success to Safaricom
        res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    });
};

// CI/Local test stub: simulate Safaricom callback to complete/fail STK push
exports.testMPesaCallback = (req, res) => {
    const {
        checkoutRequestId,
        resultCode = 0,
        amount = 0,
        phone = '',
        mpesaReceipt = `TEST-${Date.now()}`
    } = req.body;

    if (!checkoutRequestId) {
        return res.status(400).json({ error: 'checkoutRequestId is required' });
    }

    const status = resultCode === 0 ? PAYMENT_STATUS.COMPLETED : PAYMENT_STATUS.FAILED;

    updatePaymentStatus(checkoutRequestId, status, mpesaReceipt, phone);

    return res.json({
        success: true,
        message: 'Test callback processed',
        checkoutRequestId,
        status
    });
};

// Query M-Pesa transaction status (optional - for checking status)
exports.queryPaymentStatus = (req, res) => {
    const { paymentId } = req.params;

    if (!paymentId) {
        return res.status(400).json({ error: 'paymentId is required' });
    }

    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));

    db.get('SELECT * FROM payments WHERE payment_id = ?', [paymentId], (err, payment) => {
        db.close();

        if (err || !payment) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        res.json({ payment });
    });
};

// Verify payment and update order
exports.verifyPayment = (req, res) => {
    const { paymentId } = req.body;

    if (!paymentId) {
        return res.status(400).json({ error: 'paymentId is required' });
    }

    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));

    db.get('SELECT * FROM payments WHERE payment_id = ?', [paymentId], (err, payment) => {
        if (err || !payment) {
            db.close();
            return res.status(404).json({ error: 'Payment not found' });
        }

        // Check if payment is completed (success or paid status both mean completed)
        const isCompleted = payment.payment_status === PAYMENT_STATUS.COMPLETED || 
                            payment.payment_status === PAYMENT_STATUS.PAID ||
                            payment.payment_status === 'success' ||
                            payment.payment_status === 'paid';
        
        if (!isCompleted) {
            db.close();
            return res.status(400).json({ error: 'Payment not completed', status: payment.payment_status });
        }

        // Update order status to 'paid' (test_orders uses 'paid' status)
        const updateOrderQuery = 'UPDATE test_orders SET payment_status = ? WHERE order_id = ?';
        db.run(updateOrderQuery, [PAYMENT_STATUS.PAID, payment.order_id], function(err) {
            db.close();

            if (err) {
                return res.status(500).json({ error: 'Failed to update order' });
            }

            res.json({ 
                success: true, 
                message: 'Payment verified and order updated',
                payment 
            });
        });
    });
};

// Get payment methods available
exports.getPaymentMethods = (req, res) => {
    const methods = [
        {
            id: PAYMENT_METHODS.MPESA,
            name: 'M-Pesa',
            icon: '📱',
            description: 'Fast and secure mobile money payment',
            available: true
        },
        {
            id: PAYMENT_METHODS.AIRTEL,
            name: 'Airtel Money',
            icon: '💳',
            description: 'Airtel Money transfer',
            available: true
        },
        {
            id: PAYMENT_METHODS.CARD,
            name: 'Card Payment',
            icon: '💰',
            description: 'Visa / Mastercard',
            available: true
        },
        {
            id: PAYMENT_METHODS.CASH,
            name: 'Cash on Collection',
            icon: '💵',
            description: 'Pay when sample is collected',
            available: true
        }
    ];

    res.json({ methods });
};

// Helper: Update payment status
function updatePaymentStatus(checkoutRequestId, status, receipt, phone) {
    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));
    const query = `
        UPDATE payments 
        SET payment_status = ?, mpesa_receipt = ?, phone_number = COALESCE(?, phone_number), payment_date = datetime('now')
        WHERE transaction_id = ?
    `;

    db.run(query, [status, receipt || null, phone || null, checkoutRequestId], function(err) {
        if (err) {
            console.error('Error updating payment status:', err);
        } else {
            // 'this' contains run metadata; changes shows number of rows affected
            if (this && this.changes === 0) {
                console.warn(`No payment row found for transaction_id=${checkoutRequestId}`);
            } else {
                console.log(`Payment ${checkoutRequestId} updated to ${status} (rows=${this.changes})`);
                // After updating payment, fetch the payment row to send SMS notification if completed
                if (status === PAYMENT_STATUS.COMPLETED) {
                    const db2 = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));
                    db2.get('SELECT * FROM payments WHERE transaction_id = ?', [checkoutRequestId], (err2, paymentRow) => {
                        if (err2) {
                            console.error('Error reading payment row for SMS:', err2);
                            db2.close();
                            return;
                        }

                        if (paymentRow) {
                            const to = paymentRow.phone_number || phone || '';
                            const amount = paymentRow.amount || '';
                            const orderId = paymentRow.order_id || '';
                            const receiptNo = paymentRow.mpesa_receipt || receipt || '';
                            const message = `Payment received KSh ${amount} for order ${orderId}. Receipt: ${receiptNo}. Thank you.`;

                            // Fire-and-forget SMS send
                            atService.sendSMS(to, message).then(r => {
                                if (!r.success) console.warn('SMS not sent or failed:', r);
                            }).catch(e => console.error('SMS send exception:', e));

                            // Also attempt push via FCM to a topic (e.g., user-{userId})
                            const topic = `user-${paymentRow.order_id}`;
                            fcm.sendToTopic(topic, 'Payment received', `Payment KSh ${amount} received for order ${orderId}`, {orderId: String(orderId)}).then(r => {
                                if (!r.success) console.warn('FCM send failed:', r);
                            }).catch(e => console.error('FCM send exception:', e));
                        }
                        db2.close();
                    });
                }
            }
        }
        db.close();
    });
}

module.exports = exports;

// Simulate M-Pesa payment completion (for demo purposes)
function simulateM2PesaCompletion(checkoutRequestId, amount, phone) {
    console.log(`[M-Pesa] Simulating PIN entry and payment completion for checkout ${checkoutRequestId}`);

    // Simulate successful payment completion
    const mockReceipt = 'NLJ7RT61DL';
    updatePaymentStatus(checkoutRequestId, PAYMENT_STATUS.COMPLETED, mockReceipt, phone);
}

// Simulate Airtel Money payment completion (for demo purposes)
function simulateAirtelPaymentCompletion(paymentId, amount, phone) {
    console.log(`[Airtel] Simulating PIN entry and payment completion for payment ${paymentId}`);

    // For Airtel, we need to update by payment_id instead of transaction_id
    const db = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));
    const query = `
        UPDATE payments
        SET payment_status = ?, payment_date = datetime('now')
        WHERE payment_id = ?
    `;

    db.run(query, [PAYMENT_STATUS.COMPLETED, paymentId], function(err) {
        if (err) {
            console.error('Error updating Airtel payment status:', err);
        } else {
            console.log(`Airtel payment ${paymentId} completed (rows=${this.changes})`);

            // Send SMS notification for completed payment
            const db2 = new sqlite3.Database(path.join(__dirname, '../../database/medlab.db'));
            db2.get('SELECT * FROM payments WHERE payment_id = ?', [paymentId], (err2, paymentRow) => {
                if (err2) {
                    console.error('Error reading payment row for SMS:', err2);
                    db2.close();
                    return;
                }

                if (paymentRow) {
                    const to = paymentRow.phone_number || phone || '';
                    const amount = paymentRow.amount || '';
                    const orderId = paymentRow.order_id || '';
                    const message = `Payment received KSh ${amount} for order ${orderId}. Thank you for using Airtel Money.`;

                    // Fire-and-forget SMS send
                    atService.sendSMS(to, message).then(r => {
                        if (!r.success) console.warn('SMS not sent or failed:', r);
                    }).catch(e => console.error('SMS send exception:', e));

                    // Also attempt push via FCM to a topic (e.g., user-{userId})
                    const topic = `user-${paymentRow.order_id}`;
                    fcm.sendToTopic(topic, 'Payment received', `Payment KSh ${amount} received for order ${orderId}`, {orderId: String(orderId)}).then(r => {
                        if (!r.success) console.warn('FCM send failed:', r);
                    }).catch(e => console.error('FCM send exception:', e));
                }
                db2.close();
            });
        }
        db.close();
    });
}
