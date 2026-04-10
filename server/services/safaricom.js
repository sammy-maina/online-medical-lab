/**
 * Safaricom M-Pesa Daraja API Service
 * Integrates with Safaricom's M-Pesa platform for mobile payments
 */

const fetch = global.fetch || require('node-fetch');

// Validate M-Pesa configuration on startup
function validateMpesaConfig() {
    const requiredVars = [
        'MPESA_CONSUMER_KEY',
        'MPESA_CONSUMER_SECRET',
        'MPESA_SHORTCODE',
        'MPESA_PASSKEY',
        'MPESA_CALLBACK_URL'
    ];
    
    const missing = requiredVars.filter(key => !process.env[key]);
    if (missing.length > 0) {
        console.error('❌ M-PESA Configuration Error: Missing required environment variables:');
        missing.forEach(key => console.error(`   - ${key}`));
        console.error('\nPlease set all required variables in your .env file.');
        console.error('See .env.production.example for template.');
        throw new Error('M-Pesa configuration incomplete');
    }
}

// Safaricom API Configuration
const config = {
    // Sandbox URLs (change to production URLs for live)
    baseUrl: process.env.MPESA_ENV === 'production' 
        ? 'https://api.safaricom.co.ke' 
        : 'https://sandbox.safaricom.co.ke',
    
    // OAuth credentials (NO DEFAULTS - must be configured)
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    
    // Business short code (Paybill or Till number)
    shortcode: process.env.MPESA_SHORTCODE,
    passkey: process.env.MPESA_PASSKEY,
    
    // Callback URLs
    callbackUrl: process.env.MPESA_CALLBACK_URL,
    validationUrl: process.env.MPESA_VALIDATION_URL,
    confirmationUrl: process.env.MPESA_CONFIRMATION_URL,
    
    // Timeout for API calls
    timeout: 30000
};

// Simulation mode check
const SIMULATION_MODE = process.env.MPESA_SIMULATION === 'true';

// Only validate real config if not in simulation mode
if (!SIMULATION_MODE) {
    validateMpesaConfig();
} else {
    console.log('🧪 M-Pesa SIMULATION MODE enabled - no real API calls');
}

// Add rate limiting state
const requestTimestamps = new Map(); // endpoint -> timestamps
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 20; // Conservative for sandbox

// Utility: Check rate limit
function checkRateLimit(endpoint) {
    const now = Date.now();
    const timestamps = requestTimestamps.get(endpoint) || [];
    
    // Remove old timestamps
    const validTimestamps = timestamps.filter(ts => now - ts < RATE_LIMIT_WINDOW);
    requestTimestamps.set(endpoint, validTimestamps);
    
    if (validTimestamps.length >= MAX_REQUESTS_PER_WINDOW) {
        throw new Error(`Rate limit exceeded for ${endpoint}. Please wait 1 minute.`);
    }
    
    validTimestamps.push(now);
    requestTimestamps.set(endpoint, validTimestamps);
}

// Utility: Retry with exponential backoff
async function retryWithBackoff(fn, maxRetries = 3) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (attempt === maxRetries || !error.message.includes('429') && !error.message.includes('too many requests')) {
                throw error;
            }
            
            const delay = Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
            console.log(`[Retry ${attempt}/${maxRetries}] Waiting ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    throw lastError;
}

// Cache for access token
let accessToken = null;
let tokenExpiry = null;

/**
 * Generate OAuth Access Token
 * @returns {Promise<string>} Access token
 */
async function getAccessToken() {
    // SIMULATION MODE: Return mock token
    if (SIMULATION_MODE) {
        return 'SIMULATION_ACCESS_TOKEN_' + Date.now();
    }
    
    // Return cached token if still valid (FIX: More robust caching)
    if (accessToken && tokenExpiry && Date.now() < tokenExpiry - 60000) { // Refresh 1min early
        console.log('[Token] Using cached token');
        return accessToken;
    }

    checkRateLimit('oauth_token');
    
    const credentials = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString('base64');
    
    const url = `${config.baseUrl}/oauth/v1/generate?grant_type=client_credentials`;
    
    const token = await retryWithBackoff(async () => {
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': `Basic ${credentials}`,
                'Content-Type': 'application/json'
            },
            signal: AbortSignal.timeout(config.timeout)
        });

        if (response.status === 429) {
            throw new Error('Rate limit exceeded - too many requests from this IP');
        }

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errorText}`);
        }

        const data = await response.json();
        
        if (data.access_token) {
            // Cache token (expires in 55 minutes to be safe)
            accessToken = data.access_token;
            tokenExpiry = Date.now() + (55 * 60 * 1000);
            console.log('[Token] New token cached');
            return accessToken;
        } else {
            throw new Error(data.error_description || 'Failed to get access token');
        }
    });
    
    return token;
}

/**
 * Generate STK Push Password
 * @returns {string} Encoded password
 */
function generatePassword() {
    const timestamp = getTimestamp();
    const passkey = config.passkey;
    const shortcode = config.shortcode;
    
    // Concatenate: shortcode + passkey + timestamp
    const str = `${shortcode}${passkey}${timestamp}`;
    return Buffer.from(str).toString('base64');
}

/**
 * Get current timestamp in format YYYYMMDDHHmmss
 * @returns {string} Timestamp
 */
function getTimestamp() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    
    return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

/**
 * Initiate STK Push Payment (Lipa na M-Pesa)
 * @param {string} phone - Customer phone number (2547xxxxxxxx format)
 * @param {number} amount - Amount to pay
 * @param {string} accountReference - Account reference (e.g., order number)
 * @param {string} transactionDesc - Transaction description
 * @returns {Promise<object>} STK Push response
 */
async function stkPush(phone, amount, accountReference, transactionDesc) {
    // SIMULATION MODE
    if (SIMULATION_MODE) {
        console.log(`🧪 SIMULATED STK Push to ${phone} for KSh ${amount}`);
        return {
            success: true,
            responseCode: '0',
            responseDescription: 'Success. Request accepted for processing',
            checkoutRequestId: `ws_SIM_${Date.now()}_${Math.random().toString(36).substr(2, 4).toUpperCase()}`,
            customerMessage: 'Success. Enter your PIN to authorize the transaction',
            merchantRequestId: `MERCHANT_${Date.now()}`
        };
    }

    checkRateLimit('stkpush');
    
    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const password = generatePassword();
    
    // Format phone number (ensure 254 format)
    const formattedPhone = formatPhoneNumber(phone);
    
    const requestBody = {
        BusinessShortCode: config.shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: 'CustomerPayBillOnline',
        Amount: Math.ceil(amount), // Ensure integer
        PartyA: formattedPhone,
        PartyB: config.shortcode,
        PhoneNumber: formattedPhone,
        CallBackURL: config.callbackUrl,
        AccountReference: accountReference,
        TransactionDesc: transactionDesc || 'MedLab Payment'
    };
    
    const url = `${config.baseUrl}/mpesa/stkpush/v1/processrequest`;
    
    const result = await retryWithBackoff(async () => {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(config.timeout)
        });
        
        if (response.status === 429) {
            throw new Error('Rate limit exceeded - too many requests from this IP. Please wait.');
        }

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errorText}`);
        }
        
        const data = await response.json();
        
        console.log('[Safaricom] STK Push Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            responseCode: data.ResponseCode,
            responseDescription: data.ResponseDescription,
            checkoutRequestId: data.CheckoutRequestID,
            customerMessage: data.CustomerMessage,
            merchantRequestId: data.MerchantRequestID
        };
    });
    
    return result;
}

/**
 * Query STK Push Payment Status
 * @param {string} checkoutRequestId - Checkout request ID from STK Push
 * @returns {Promise<object>} Query response
 */
async function queryStkStatus(checkoutRequestId) {
    const token = await getAccessToken();
    const timestamp = getTimestamp();
    const password = generatePassword();
    
    const requestBody = {
        BusinessShortCode: config.shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId
    };
    
    const url = `${config.baseUrl}/mpesa/stkpushquery/v1/query`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] STK Query Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            responseCode: data.ResponseCode,
            responseDescription: data.ResponseDescription,
            resultCode: data.ResultCode,
            resultDesc: data.ResultDesc,
            checkoutRequestId: data.CheckoutRequestID,
            merchantRequestId: data.MerchantRequestID
        };
    } catch (error) {
        console.error('[Safaricom] STK Query Error:', error.message);
        throw error;
    }
}

/**
 * Simulate C2B Payment (for testing)
 * @param {string} shortCode - Short code (Paybill or Till)
 * @param {number} amount - Amount
 * @param {string} msisdn - Phone number
 * @param {string} billRefNumber - Bill reference number
 * @returns {Promise<object>} Simulation response
 */
async function simulateC2BPayment(shortCode, amount, msisdn, billRefNumber) {
    const token = await getAccessToken();
    
    const requestBody = {
        ShortCode: shortCode || config.shortcode,
        CommandID: 'CustomerPayBillOnline',
        Amount: Math.ceil(amount),
        Msisdn: formatPhoneNumber(msisdn),
        BillRefNumber: billRefNumber
    };
    
    const url = `${config.baseUrl}/mpesa/c2b/v1/simulate`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] C2B Simulate Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] C2B Simulate Error:', error.message);
        throw error;
    }
}

/**
 * Register C2B Validation and Confirmation URLs
 * @returns {Promise<object>} Registration response
 */
async function registerC2BUrls() {
    const token = await getAccessToken();
    
    const requestBody = {
        ShortCode: config.shortcode,
        ResponseType: 'Completed',
        ConfirmationURL: config.confirmationUrl,
        ValidationURL: config.validationUrl
    };
    
    const url = `${config.baseUrl}/mpesa/c2b/v1/registerurl`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] C2B Register Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] C2B Register Error:', error.message);
        throw error;
    }
}

/**
 * Query Account Balance
 * @param {string} identifierType - Identifier type (1=MSISDN, 2=Till, 4=Shortcode)
 * @param {string} remarks - Remarks for the transaction
 * @returns {Promise<object>} Balance response
 */
async function queryAccountBalance(identifierType = '4', remarks = 'Balance query') {
    const token = await getAccessToken();
    
    const requestBody = {
        Initiator: process.env.MPESA_INITIATOR_NAME || 'test_initiator',
        SecurityCredential: process.env.MPESA_INITIATOR_PASSWORD || 'test_password',
        CommandID: 'AccountBalance',
        PartyA: config.shortcode,
        IdentifierType: identifierType,
        Remarks: remarks,
        QueueTimeOutURL: `${config.callbackUrl}/timeout`,
        ResultURL: `${config.callbackUrl}/balance`
    };
    
    const url = `${config.baseUrl}/mpesa/accountbalance/v1/query`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] Balance Query Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] Balance Query Error:', error.message);
        throw error;
    }
}

/**
 * Reverse a Transaction
 * @param {string} transactionId - Transaction ID to reverse
 * @param {number} amount - Amount to reverse
 * @param {string} remarks - Remarks
 * @param {string} occasion - Occasion
 * @returns {Promise<object>} Reversal response
 */
async function reverseTransaction(transactionId, amount, remarks = 'Reversal', occasion = '') {
    const token = await getAccessToken();
    
    const requestBody = {
        Initiator: process.env.MPESA_INITIATOR_NAME || 'test_initiator',
        SecurityCredential: process.env.MPESA_INITIATOR_PASSWORD || 'test_password',
        CommandID: 'TransactionReversal',
        TransactionID: transactionId,
        Amount: Math.ceil(amount),
        ReceiverParty: config.shortcode,
        RecieverIdentifierType: '4',
        ResultURL: `${config.callbackUrl}/reversal/result`,
        QueueTimeOutURL: `${config.callbackUrl}/reversal/timeout`,
        Remarks: remarks,
        Occasion: occasion
    };
    
    const url = `${config.baseUrl}/mpesa/reversal/v1/request`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] Reversal Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] Reversal Error:', error.message);
        throw error;
    }
}

/**
 * B2C Payment (Business to Customer)
 * @param {string} phone - Customer phone number
 * @param {number} amount - Amount to send
 * @param {string} commandId - Command ID (SalaryPayment, BusinessPayment, PromotionPayment)
 * @param {string} remarks - Remarks
 * @returns {Promise<object>} B2C response
 */
async function b2cPayment(phone, amount, commandId = 'BusinessPayment', remarks = 'B2C Payment') {
    const token = await getAccessToken();
    
    const requestBody = {
        InitiatorName: process.env.MPESA_INITIATOR_NAME || 'test_initiator',
        SecurityCredential: process.env.MPESA_INITIATOR_PASSWORD || 'test_password',
        CommandID: commandId,
        Amount: Math.ceil(amount),
        PartyA: config.shortcode,
        PartyB: formatPhoneNumber(phone),
        Remarks: remarks,
        QueueTimeOutURL: `${config.callbackUrl}/b2c/timeout`,
        ResultURL: `${config.callbackUrl}/b2c/result`,
        Occasion: remarks
    };
    
    const url = `${config.baseUrl}/mpesa/b2c/v1/paymentrequest`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] B2C Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] B2C Error:', error.message);
        throw error;
    }
}

/**
 * B2B Payment (Business to Business)
 * @param {string} receiverShortcode - Receiver's shortcode
 * @param {number} amount - Amount to pay
 * @param {string} commandId - Command ID
 * @param {string} remarks - Remarks
 * @returns {Promise<object>} B2B response
 */
async function b2bPayment(receiverShortcode, amount, commandId = 'BusinessPayment', remarks = 'B2B Payment') {
    const token = await getAccessToken();
    
    const requestBody = {
        Initiator: process.env.MPESA_INITIATOR_NAME || 'test_initiator',
        SecurityCredential: process.env.MPESA_INITIATOR_PASSWORD || 'test_password',
        CommandID: commandId,
        SenderIdentifierType: '4',
        RecieverIdentifierType: '4',
        Amount: Math.ceil(amount),
        PartyA: config.shortcode,
        PartyB: receiverShortcode,
        AccountReference: 'B2B Payment',
        Remarks: remarks,
        QueueTimeOutURL: `${config.callbackUrl}/b2b/timeout`,
        ResultURL: `${config.callbackUrl}/b2b/result`
    };
    
    const url = `${config.baseUrl}/mpesa/b2b/v1/paymentrequest`;
    
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });
        
        const data = await response.json();
        
        console.log('[Safaricom] B2B Response:', JSON.stringify(data));
        
        return {
            success: response.ok,
            response: data
        };
    } catch (error) {
        console.error('[Safaricom] B2B Error:', error.message);
        throw error;
    }
}

/**
 * Format phone number to 254 format
 * @param {string} phone - Phone number
 * @returns {string} Formatted phone number
 */
function formatPhoneNumber(phone) {
    if (!phone) return '';
    
    // Remove any non-digit characters
    let cleaned = phone.replace(/\D/g, '');
    
    // If starts with 0, replace with 254
    if (cleaned.startsWith('0')) {
        cleaned = '254' + cleaned.substring(1);
    }
    
    // If doesn't start with 254, add it
    if (!cleaned.startsWith('254')) {
        cleaned = '254' + cleaned;
    }
    
    return cleaned;
}

/**
 * Parse STK Callback data
 * @param {object} callbackData - Raw callback data from Safaricom
 * @returns {object} Parsed callback data
 */
function parseStkCallback(callbackData) {
    const body = callbackData.Body || {};
    const stkCallback = body.stkCallback || {};
    
    const resultCode = stkCallback.ResultCode;
    const resultDesc = stkCallback.ResultDesc;
    const checkoutRequestId = stkCallback.CheckoutRequestID;
    const merchantRequestId = stkCallback.MerchantRequestID;
    
    // Parse callback metadata
    const callbackMetadata = stkCallback.CallbackMetadata || {};
    const items = callbackMetadata.Item || [];
    
    let amount = null;
    let receipt = null;
    let phone = null;
    let transactionDate = null;
    
    items.forEach(item => {
        const name = item.Name || '';
        const value = item.Value;
        
        if (name === 'Amount') amount = value;
        if (name === 'MpesaReceiptNumber') receipt = value;
        if (name === 'PhoneNumber') phone = value;
        if (name === 'TransactionDate') transactionDate = value;
    });
    
    return {
        success: resultCode === 0,
        resultCode,
        resultDesc,
        checkoutRequestId,
        merchantRequestId,
        amount,
        receipt,
        phone,
        transactionDate
    };
}

/**
 * Parse C2B Callback data
 * @param {object} callbackData - Raw callback data from Safaricom
 * @returns {object} Parsed callback data
 */
function parseC2bCallback(callbackData) {
    return {
        transactionType: callbackData.TransactionType || '',
        transID: callbackData.TransID || '',
        transTime: callbackData.TransTime || '',
        transAmount: callbackData.TransAmount || 0,
        businessShortCode: callbackData.BusinessShortCode || '',
        billRefNumber: callbackData.BillRefNumber || '',
        invoiceNumber: callbackData.InvoiceNumber || '',
        accountNumber: callbackData.AccountNumber || '',
        msisdn: callbackData.MSISDN || '',
        firstName: callbackData.FirstName || '',
        middleName: callbackData.MiddleName || '',
        lastName: callbackData.LastName || ''
    };
}

module.exports = {
    config,
    getAccessToken,
    generatePassword,
    getTimestamp,
    stkPush,
    queryStkStatus,
    simulateC2BPayment,
    registerC2BUrls,
    queryAccountBalance,
    reverseTransaction,
    b2cPayment,
    b2bPayment,
    formatPhoneNumber,
    parseStkCallback,
    parseC2bCallback
};
