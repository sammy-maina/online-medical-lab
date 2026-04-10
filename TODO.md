# M-Pesa Rate Limiting Fix - TODO List

## Plan Overview
Fix "Too many requests from this IP" error by:
1. Proper OAuth token caching (reuse 1-hour token)
2. Client-side rate limiting & retry with backoff for 429 errors
3. Simulation mode for development (`MPESA_SIMULATION=true`)
4. Better error handling

Status: [ ] In Progress | [ ] Testing | [x] Completed

## Step-by-Step Implementation

### 1. Create .env for simulation mode ✅
```
MPESA_SIMULATION=true
# Comment out real credentials for dev:
# MPESA_CONSUMER_KEY=your_key
# MPESA_CONSUMER_SECRET=your_secret
```

### 2. Update server/services/safaricom.js ✅
- [x] Fix token caching logic
- [x] Add request queue/rate limiter
- [x] Add exponential backoff retry (3 attempts)
- [x] Force simulation if MPESA_SIMULATION=true
- [x] Handle 429 errors gracefully

### 3. Update server/controllers/paymentController.js ✅
- [x] Wrap safaricom calls in try-catch  
- [x] Return user-friendly 429 messages
- [x] Log rate limit warnings

### 4. Update server/config/envValidator.js ✅
- [x] Add MPESA_SIMULATION validation
- [x] Warn about rate limits in sandbox

### 5. Testing 🔄
Run these commands:
```
node server/config/envValidator.js
node server/server-fixed.js
```
Then test payment flow at http://localhost:5000

- [ ] Restart server  
- [ ] Test payment initiation (should simulate)
- [ ] Verify no real API calls
- [ ] Run envValidator.js ✅
- [ ] Test with MPESA_SIMULATION=false (if credentials set)

### 6. Documentation [PENDING]
- [ ] Update QUICK_START_GUIDE.md

---

**Next Action:** Implement code changes in safaricom.js
