/**
 * Compile-time contract for the portal notice server actions. There is no runtime code here.
 *
 * `tsc --noEmit` (the package `typecheck` script, which CI's `nx affected -t typecheck` runs)
 * enforces these assertions: this is a plain `.ts` file under `src/`, so the package tsconfig
 * covers it, unlike `*.test.ts` files, which it excludes.
 *
 * Why they exist: `ActionPermissionError` is aliased to `never` repo-wide, so casting a guard
 * result to it silently erases the permission-refusal branch from an action's result type.
 * Each action must keep `{ permissionError: string }` (`NoticeActionRefusal`) in its result.
 *
 * Keep this file out of every barrel and do not mark it `'use server'`.
 */
import type {
  listClientPortalNotices,
  getClientPortalNotice,
  createClientPortalNotice,
  updateClientPortalNotice,
  deleteClientPortalNotice,
  previewClientPortalNoticeAudience,
} from './clientPortalNoticeActions';

type Refusal = { permissionError: string };

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsUnknown<T> = IsAny<T> extends true ? false : unknown extends T ? true : false;

/** True only when R is a real type (not any/unknown) whose union includes the refusal branch. */
type IncludesRefusal<R> = IsAny<R> extends true
  ? false
  : IsUnknown<R> extends true
    ? false
    : [Refusal] extends [R]
      ? true
      : false;

type AssertTrue<T extends true> = T;

type ResultOf<F extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<F>>;

export type ListNoticesKeepsRefusal = AssertTrue<IncludesRefusal<ResultOf<typeof listClientPortalNotices>>>;
export type GetNoticeKeepsRefusal = AssertTrue<IncludesRefusal<ResultOf<typeof getClientPortalNotice>>>;
export type CreateNoticeKeepsRefusal = AssertTrue<IncludesRefusal<ResultOf<typeof createClientPortalNotice>>>;
export type UpdateNoticeKeepsRefusal = AssertTrue<IncludesRefusal<ResultOf<typeof updateClientPortalNotice>>>;
export type DeleteNoticeKeepsRefusal = AssertTrue<IncludesRefusal<ResultOf<typeof deleteClientPortalNotice>>>;
export type PreviewNoticeAudienceKeepsRefusal = AssertTrue<
  IncludesRefusal<ResultOf<typeof previewClientPortalNoticeAudience>>
>;
