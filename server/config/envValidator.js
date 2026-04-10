/**
 * Environment Configuration Validator
 * Validates all required environment variables on startup
 */

function validateEnvironment() {
    console.log('🔍 Validating environment configuration...');
    
    // Critical variables that must be set
    const criticalVars = {
        'NODE_ENV': ['development', 'production', 'staging'],
        'JWT_SECRET': null, // Must exist and not be default
        
        // M-Pesa (required for PRODUCTION only)
        'MPESA_SIMULATION': ['true', 'false']
    };
    
    // Optional M-Pesa vars (warn if missing in production and not simulating)
    const mpesaOptional = [
        'MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 
        'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_CALLBACK_URL'
    ];
    
    // Optional variables with defaults
    const optionalVars = {
        'PORT': '5000',
        'LOG_LEVEL': 'info',
        'ALLOWED_ORIGINS': 'http://localhost:5000',
        'DATABASE_PATH': './database/medlab.db',
    };
    
    const errors = [];
    const warnings = [];
    
    // Check critical variables
    for (const [key, allowedValues] of Object.entries(criticalVars)) {
        const value = process.env[key];
        
        if (!value) {
            errors.push(`Missing required environment variable: ${key}`);
        } else if (allowedValues && !allowedValues.includes(value)) {
            errors.push(`${key} must be one of: ${allowedValues.join(', ')}`);
        }
        
        // Check for placeholder/weak values in production
        if (process.env.NODE_ENV === 'production') {
            if (key === 'JWT_SECRET' && (
                value.includes('change_in_production') ||
                value.includes('placeholder') ||
                value.length < 32
            )) {
                errors.push(`JWT_SECRET is too weak or not changed for production. Must be at least 32 characters.`);
            }
            
            // M-Pesa simulation check
            if (process.env.MPESA_SIMULATION === 'true') {
                warnings.push('🧪 M-Pesa SIMULATION MODE active - no real payments processed');
            }
            
            // Production without simulation needs real M-Pesa creds
            if (process.env.MPESA_SIMULATION !== 'true') {
                mpesaOptional.forEach(mpesaVar => {
                    if (!process.env[mpesaVar]) {
                        errors.push(`Production requires real ${mpesaVar}`);
                    } else if (process.env[mpesaVar].includes('example') || process.env[mpesaVar].includes('placeholder')) {
                        errors.push(`${mpesaVar} is placeholder. Set real credentials for production.`);
                    }
                });
            }
        }
    }
    
    // Warn about missing optional variables
    for (const [key, defaultValue] of Object.entries(optionalVars)) {
        if (!process.env[key]) {
            warnings.push(`${key} not set, using default: ${defaultValue}`);
        }
    }
    
    // Validate CORS origins in production
    if (process.env.NODE_ENV === 'production') {
        const origins = process.env.ALLOWED_ORIGINS || '';
        if (origins.includes('localhost') || origins.includes('yourdomain')) {
            warnings.push('⚠️  CORS configured for development. Update ALLOWED_ORIGINS for production domain.');
        }
        if (!origins.includes('https://') && !origins.includes('http://')) {
            errors.push('CORS origins must include protocol (http:// or https://)');
        }
    }
    
    // Report results
    if (errors.length > 0) {
        console.error('\n❌ CONFIGURATION ERRORS:');
        errors.forEach((err, i) => console.error(`  ${i + 1}. ${err}`));
        console.error('\nPlease set all required variables in your .env file.');
        console.error('See .env.production.example for template.\n');
        process.exit(1);
    }
    
    if (warnings.length > 0) {
        console.warn('\n⚠️  CONFIGURATION WARNINGS:');
        warnings.forEach(warn => console.warn(`  • ${warn}`));
    }
    
    // Additional checks
    if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'development') {
        console.warn(`⚠️  Unknown NODE_ENV: ${process.env.NODE_ENV}`);
    }
    
    console.log('✅ Environment validation passed\n');
    
    // Print final config (redact sensitive values)
    console.log('📋 Configuration Summary:');
    console.log(`  • Environment: ${process.env.NODE_ENV}`);
    console.log(`  • Port: ${process.env.PORT || 5000}`);
    console.log(`  • Database: ${process.env.DATABASE_PATH || './database/medlab.db'}`);
    console.log(`  • Log Level: ${process.env.LOG_LEVEL || 'info'}`);
    console.log(`  • CORS Origins: ${(process.env.ALLOWED_ORIGINS || 'http://localhost:5000').split(',')[0]}${(process.env.ALLOWED_ORIGINS || '').split(',').length > 1 ? ' (+' + ((process.env.ALLOWED_ORIGINS || '').split(',').length - 1) + ' more)' : ''}`);
    console.log(`  • JWT Secret: ${process.env.JWT_SECRET ? '***SET***' : '⚠️ NOT SET'}`);
    console.log(`  • M-Pesa Consumer Key: ${process.env.MPESA_CONSUMER_KEY ? '***SET***' : '⚠️ NOT SET'}`);
    console.log();
}

module.exports = { validateEnvironment };
