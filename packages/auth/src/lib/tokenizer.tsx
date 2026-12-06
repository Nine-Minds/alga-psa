import jwt, { TokenExpiredError, JsonWebTokenError, NotBeforeError, SignOptions, Secret } from 'jsonwebtoken'; 

import type { IUserRegister, TokenResponse } from '@alga-psa/types'; 

import logger from '@alga-psa/core/logger';
import { getSecret } from '@alga-psa/core/secrets';


export class TokenSigningSecretMissingError extends Error {
    constructor() {
        super(
            'Token signing secret is not configured. Provide the "token_secret_key" secret (or the TOKEN_SECRET_KEY environment variable); there is no default.'
        );
        this.name = 'TokenSigningSecretMissingError';
    }
}

async function getSecretKey(): Promise<Secret> {
    // The generated token secret only. No literal fallback: a default key lets anyone forge
    // registration and password-reset tokens.
    const secretKey = await getSecret('token_secret_key', 'TOKEN_SECRET_KEY');
    if (typeof secretKey !== 'string' || secretKey.trim() === '') {
        throw new TokenSigningSecretMissingError();
    }
    return secretKey;
}

/** Fails fast (throws) when the token signing secret is missing or empty. Call at startup. */
export async function assertTokenSigningSecretConfigured(): Promise<void> {
    await getSecretKey();
}


export async function createToken(userRegister: IUserRegister) {
    logger.debug('Creating token');
    const { username, email, password, clientName, user_type, tenant, user_id } = userRegister;
    const secretKey = await getSecretKey();

    // expiresIn can be a number (seconds) or a string like '1h', '7d', etc.
    const expiresIn: string | number = process.env.TOKEN_EXPIRES || '1h';
    
    const token = jwt.sign(
        { username, email, password, clientName, user_type, tenant, user_id },
        secretKey,
        { 
            expiresIn
        } as SignOptions
    );

    return token;
}


export async function getInfoFromToken(token: string): Promise<TokenResponse> {
    try {
        logger.debug('Getting user info from token');
        const secretKey = await getSecretKey();
        const decoded = jwt.verify(token, secretKey) as IUserRegister;
        return {
            errorType: null, 
            userInfo: {
                username: decoded.username,
                email: decoded.email,
                password: decoded.password,
                clientName: decoded.clientName,
                user_type: decoded.user_type,
                tenant: decoded.tenant,
                user_id: decoded.user_id
            }
        };
    } catch (err) {
        // Pair stable identifiers with the keys translated by verifyRegisterUser.
        let error = {
            errorType: 'Unknown Error',
            messageKey: 'client-portal:auth.registration.errors.unknown'
        };
        if (err instanceof TokenExpiredError) {
            logger.error('Error decoding token: TokenExpiredError - JWT expired');
            error = {
                errorType: 'Token Expired Error',
                messageKey: 'client-portal:auth.registration.errors.tokenExpired'
            };
        } else if (err instanceof JsonWebTokenError) {
            logger.error('Error decoding token: JsonWebTokenError - Invalid JWT');
            error = {
                errorType: 'Json Web Token Error',
                messageKey: 'client-portal:auth.registration.errors.invalidToken'
            };
        } else if (err instanceof NotBeforeError) {
            logger.error('Error decoding token: NotBeforeError - JWT not active');
            error = {
                errorType: 'Not Before Error',
                messageKey: 'client-portal:auth.registration.errors.tokenNotActive'
            };
        } else {
            logger.error('Error decoding token:', err);
        }
        return {
            ...error,
            userInfo: null
        };
    }
}


export function decodeToken(token: string): jwt.JwtPayload | null {
    try {
        const decoded = jwt.decode(token);
        if (!decoded) {
            throw new Error('Failed to decode token');
        }
        return decoded as jwt.JwtPayload;
    } catch (err) {
        console.error('Error decoding token:', err);
        if (err instanceof TokenExpiredError) {
            logger.error('Error decoding token: TokenExpiredError - JWT expired');
        } else if (err instanceof JsonWebTokenError) {
            logger.error('Error decoding token: JsonWebTokenError - Invalid JWT');
        } else if (err instanceof NotBeforeError) {
            logger.error('Error decoding token: NotBeforeError - JWT not active');
        } else {
            logger.error('Error decoding token:', err);
        }
        return null;
    }
}
