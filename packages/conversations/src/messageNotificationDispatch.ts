import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getConnection, registerAfterCommitWithConnection } from '@alga-psa/db';

export interface ConversationNotificationKey {
  tenant: string;
  commentId: string;
}

type Dispatcher = (connection: Knex, key: ConversationNotificationKey) => Promise<void>;
const SLOT = Symbol.for('alga-psa.conversations.notificationDispatcher');
const host = globalThis as unknown as Record<symbol, Dispatcher | undefined>;

/** Installed by the application that owns the in-app and email transports. */
export function registerConversationNotificationDispatcher(dispatch: Dispatcher | undefined): void {
  host[SLOT] = dispatch;
}

type ConversationTransaction = Knex.Transaction & { parentTransaction?: ConversationTransaction };

export function queueConversationMessageNotification(trx: Knex.Transaction, key: ConversationNotificationKey): void {
  const dispatch = host[SLOT];
  if (!dispatch) return;
  let attempt: Promise<void> | undefined;
  const onFailure = () => logger.error('[conversations] Committed notification delivery will retry', { ...key });
  const kick = (db: Knex) => {
    if (attempt) return;
    attempt = dispatch(db, key);
    void attempt.catch(onFailure);
  };
  // Email transport has its own durable recovery. The workflow event and the
  // publication response can proceed while that transport runs.
  registerAfterCommitWithConnection(trx, kick, `conversation notification message=${key.commentId}`);

  let root: ConversationTransaction = trx;
  while (root.parentTransaction) root = root.parentTransaction;
  // Raw owners do not flush hooks. Knex can resolve on rollback, so the
  // fallback also uses a root connection and verifies committed work by key.
  void root.executionPromise.then(() => {
    setImmediate(() => {
      if (attempt) return;
      void getConnection(key.tenant).then(kick).catch(onFailure);
    });
  }, () => undefined);
}
