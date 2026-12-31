import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  type PbxApp,
  type YeastarEmulatorCore,
} from './core';

/** Yeastar's own envelope: HTTP 200 with a non-zero errcode is the failure shape. */
const ERR_AUTH_FAILED = 10003;
const ERR_NOT_FOUND = 10006;
const ERR_BAD_REQUEST = 10007;

function errcode(res: Response, code: number, message: string): void {
  res.status(200).json({ errcode: code, errmsg: message });
}

function accessToken(req: Request): string | null {
  const raw = req.query.access_token;
  if (typeof raw === 'string' && raw !== '') return raw;
  return null;
}

/** The PBX answers 403 without a User-Agent, whatever the token says. */
function requireUserAgent(req: Request, res: Response): boolean {
  if (!req.headers['user-agent']) {
    res.status(403).json({ errcode: ERR_AUTH_FAILED, errmsg: 'User-Agent is required' });
    return false;
  }
  return true;
}

export function wire(router: Router, core: YeastarEmulatorCore): void {
  router.use(express.json({ limit: '2mb' }));

  router.get(
    '/',
    route((_req, res) => {
      res.json({ ok: true, emulator: 'yeastar', exchanges: core.exchanges.length });
    }),
  );

  router.post(
    '/openapi/v1.0/get_token',
    route((req, res) => {
      if (!requireUserAgent(req, res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const token = core.issueToken(String(body.username ?? ''), String(body.password ?? ''));
      if (!token) {
        errcode(res, ERR_AUTH_FAILED, 'Username or password error');
        return;
      }
      res.json({
        errcode: 0,
        errmsg: 'SUCCESS',
        access_token_expire_time: ACCESS_TOKEN_TTL_SECONDS,
        access_token: token.token,
        refresh_token_expire_time: REFRESH_TOKEN_TTL_SECONDS,
        refresh_token: token.refreshToken,
      });
    }),
  );

  router.post(
    '/openapi/v1.0/refresh_token',
    route((req, res) => {
      if (!requireUserAgent(req, res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const token = core.refreshToken(String(body.refresh_token ?? ''));
      if (!token) {
        errcode(res, ERR_AUTH_FAILED, 'The refresh token is invalid');
        return;
      }
      res.json({
        errcode: 0,
        errmsg: 'SUCCESS',
        access_token_expire_time: ACCESS_TOKEN_TTL_SECONDS,
        access_token: token.token,
        refresh_token_expire_time: REFRESH_TOKEN_TTL_SECONDS,
        refresh_token: token.refreshToken,
      });
    }),
  );

  // Everything below needs a live access token on the query string.
  router.use('/openapi/v1.0', (req: Request, res: Response, next: NextFunction) => {
    if (!requireUserAgent(req, res)) return;
    const app = core.appForToken(accessToken(req));
    if (!app) {
      errcode(res, ERR_AUTH_FAILED, 'The access token is invalid');
      return;
    }
    // Own property name: the 3CX emulator augments express's Request with a
    // `pbxApp` of its own shape, and the two collide wherever both emulators
    // are compiled together (the suite).
    (req as Request & { yeastarApp?: PbxApp }).yeastarApp = app;
    next();
  });

  router.get(
    '/openapi/v1.0/extension/list',
    route((req, res) => {
      const all = [...core.extensions.values()];
      const page = Number(req.query.page ?? 1) || 1;
      const pageSize = Number(req.query.page_size ?? all.length) || all.length;
      const start = (page - 1) * pageSize;
      res.json({
        errcode: 0,
        errmsg: 'SUCCESS',
        total_number: all.length,
        data: all.slice(start, start + pageSize),
      });
    }),
  );

  router.get(
    '/openapi/v1.0/recording/download',
    route((req, res) => {
      const file = typeof req.query.file === 'string' ? req.query.file : '';
      if (!file) {
        errcode(res, ERR_BAD_REQUEST, 'file is required');
        return;
      }
      if (!core.recordingBytesFor(file)) {
        errcode(res, ERR_NOT_FOUND, 'The recording does not exist');
        return;
      }
      // The real PBX mints a URL valid for 30 minutes; the token must be
      // appended by the caller, exactly as on the API calls above.
      res.json({
        errcode: 0,
        errmsg: 'SUCCESS',
        file,
        download_resource_url: `/openapi/v1.0/resource/fetch?file=${encodeURIComponent(file)}`,
      });
    }),
  );

  router.get(
    '/openapi/v1.0/resource/fetch',
    route((req, res) => {
      const file = typeof req.query.file === 'string' ? req.query.file : '';
      const bytes = core.recordingBytesFor(file);
      if (!bytes) {
        errcode(res, ERR_NOT_FOUND, 'The recording does not exist');
        return;
      }
      res.status(200).type('audio/wav').send(bytes);
    }),
  );

  router.post(
    '/openapi/v1.0/call/dial',
    route((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const caller = String(body.caller ?? '');
      const callee = String(body.callee ?? '');
      if (!caller || !callee) {
        errcode(res, ERR_BAD_REQUEST, 'caller and callee are required');
        return;
      }
      if (!core.extensions.has(caller)) {
        errcode(res, ERR_NOT_FOUND, 'The calling extension does not exist');
        return;
      }
      const dial = core.dial(caller, callee);
      res.json({ errcode: 0, errmsg: 'SUCCESS', call_id: `dial-${core.dials.length}`, ...dial });
    }),
  );
}
