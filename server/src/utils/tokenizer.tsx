import jwt, { TokenExpiredError, JsonWebTokenError, NotBeforeError, SignOptions, Secret } from 'jsonwebtoken'; 

import { IUserRegister, TokenResponse } from 'server/src/interfaces'; 

import logger from 'server/src/utils/logger';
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
    const { username, email, password, clientName, user_type } = userRegister;
    const secretKey = await getSecretKey();

    // expiresIn can be a number (seconds) or a string like '1h', '7d', etc.
    const expiresIn: string | number = process.env.TOKEN_EXPIRES || '1h';
    
    const token = jwt.sign(
        { username, email, password, clientName, user_type },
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
                user_type: decoded.user_type
            }
        };
    } catch (err) {
        let errorType = '';
        if (err instanceof TokenExpiredError) {
            logger.error('Error decoding token: TokenExpiredError - JWT expired');
            errorType = 'Token Expired Error';
        } else if (err instanceof JsonWebTokenError) {
            logger.error('Error decoding token: JsonWebTokenError - Invalid JWT');
            errorType = 'Json Web Token Error';
        } else if (err instanceof NotBeforeError) {
            logger.error('Error decoding token: NotBeforeError - JWT not active');
            errorType = 'Not Before Error';
        } else {
            logger.error('Error decoding token:', err);
            errorType = 'Unknown Error';
        }
        return {
            errorType,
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
