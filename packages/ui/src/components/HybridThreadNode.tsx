'use client';

import React from 'react';
import { ChevronDown, ChevronUp, ExternalLink, MessageCircle } from 'lucide-react';
import { useTranslation } from '../lib/i18n/client';
import type { CommentThreadGroup } from './CommentThreadList';
import './CommentThread.css';

export interface HybridThreadNodeRenderContext {
  depth: number;
  visualDepth: number;
  hasChildren: boolean;
  isSubThread: boolean;
}

export interface HybridThreadNodeProps<TComment> {
  group: CommentThreadGroup<TComment>;
  comment: TComment;
  getCommentId: (comment: TComment) => string | null | undefined;
  renderComment: (comment: TComment, context: HybridThreadNodeRenderContext) => React.ReactNode;
  renderThreadBar?: (params: {
    comment: TComment;
    children: TComment[];
    depth: number;
    visualDepth: number;
    isSubThread: boolean;
    isExpanded: boolean;
    onToggleCollapse: () => void;
    onOpenPanel?: () => void;
  }) => React.ReactNode;
  onOpenPanel?: (commentId: string) => void;
  depth?: number;
  /**
   * When a root thread has more direct replies than this, only the newest
   * ones are shown with a "Show N earlier replies" control above them.
   * Applies to the root level only; omit to always render every reply.
   */
  autoCollapseAfter?: number;
  /** Reveal a linked reply, including replies in collapsed branches. */
  revealCommentId?: string;
  /**
   * Deepest indent level. Replies below it render flat, in order, at that
   * level (no further indentation or thread bar), so narrow columns keep
   * their reading width.
   */
  maxIndentDepth?: number;
}

const MAX_VISUAL_DEPTH = 4;

interface DefaultThreadBarProps<TComment> {
  children: TComment[];
  visualDepth: number;
  isSubThread: boolean;
  isExpanded: boolean;
  onToggleCollapse: () => void;
  onOpenPanel?: () => void;
}

function DefaultThreadBar<TComment>({
  children,
  visualDepth,
  isSubThread,
  isExpanded,
  onToggleCollapse,
  onOpenPanel,
}: DefaultThreadBarProps<TComment>) {
  const { t } = useTranslation('common');
  const iconProps = { 'aria-hidden': true, focusable: false } as const;
  const replyCount = children.length;
  const repliesLabel = t('commentThread.replies', {
    count: replyCount,
    defaultValue: replyCount === 1 ? `${replyCount} reply` : `${replyCount} replies`,
  });
  const toggleLabel = isExpanded
    ? t('commentThread.collapse', 'Collapse')
    : t('commentThread.expand', 'Expand');
  const showInDrawerLabel = t('commentThread.showInDrawer', 'Show in drawer');
  return (
    <div
      className={[
        'comment-thread-bar',
        `depth-${visualDepth}`,
        isSubThread ? 'comment-thread-bar-subthread' : null,
      ].filter(Boolean).join(' ')}
    >
      <span className="comment-thread-bar-pill comment-thread-bar-count">
        <MessageCircle size={12} strokeWidth={2} {...iconProps} />
        {repliesLabel}
      </span>
      <button
        type="button"
        className="comment-thread-bar-pill comment-thread-bar-pill-button"
        onClick={onToggleCollapse}
      >
        {isExpanded ? (
          <ChevronUp size={12} strokeWidth={2} {...iconProps} />
        ) : (
          <ChevronDown size={12} strokeWidth={2} {...iconProps} />
        )}
        {toggleLabel}
      </button>
      {!isExpanded && onOpenPanel && (
        <button
          type="button"
          className="comment-thread-bar-pill comment-thread-bar-pill-button"
          onClick={onOpenPanel}
        >
          <ExternalLink size={12} strokeWidth={2} {...iconProps} />
          {showInDrawerLabel}
        </button>
      )}
    </div>
  );
}

function defaultThreadBar<TComment>(params: DefaultThreadBarProps<TComment>) {
  return <DefaultThreadBar<TComment> {...params} />;
}

export function HybridThreadNode<TComment>({
  group,
  comment,
  getCommentId,
  renderComment,
  renderThreadBar = defaultThreadBar,
  onOpenPanel,
  depth = 0,
  autoCollapseAfter,
  revealCommentId,
  maxIndentDepth,
}: HybridThreadNodeProps<TComment>): React.ReactElement | null {
  const { t } = useTranslation('common');
  const [isExpanded, setIsExpanded] = React.useState(true);
  const [showAllChildren, setShowAllChildren] = React.useState(false);
  const commentId = getCommentId(comment);
  const children = commentId ? group.childrenByParentId.get(commentId) ?? [] : [];
  const prevChildCountRef = React.useRef(children.length);
  React.useEffect(() => {
    if (children.length > prevChildCountRef.current) {
      setIsExpanded(true);
    }
    prevChildCountRef.current = children.length;
  }, [children.length]);
  const linkedReply = revealCommentId && (depth > 0 || group.comments.some((entry) => getCommentId(entry) === revealCommentId))
    ? revealCommentId : undefined;
  React.useEffect(() => {
    if (linkedReply) {
      setIsExpanded(true);
      setShowAllChildren(true);
    }
  }, [linkedReply]);
  if (!commentId) {
    return null;
  }
  const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const childVisualDepth = Math.min(depth + 1, MAX_VISUAL_DEPTH);
  const hasChildren = children.length > 0;
  const isSubThread = depth > 0;

  // Root-level long threads start with only the newest replies visible; the
  // hidden count is recoverable via the "Show earlier replies" control.
  const collapseTail =
    depth === 0 &&
    !showAllChildren &&
    typeof autoCollapseAfter === 'number' &&
    autoCollapseAfter > 0 &&
    children.length > autoCollapseAfter;
  const visibleChildren = collapseTail ? children.slice(children.length - autoCollapseAfter) : children;
  const hiddenCount = children.length - visibleChildren.length;

  if (hasChildren && typeof maxIndentDepth === 'number' && depth >= maxIndentDepth) {
    return (
      <div className={['hybrid-thread-node', `depth-${visualDepth}`].join(' ')}>
        {renderComment(comment, { depth, visualDepth, hasChildren, isSubThread })}
        {children.map((child) => {
          const childId = getCommentId(child);
          return (
            <div key={childId ?? `${commentId}-${group.comments.indexOf(child)}`} className="mt-2">
              <HybridThreadNode
                group={group}
                comment={child}
                getCommentId={getCommentId}
                renderComment={renderComment}
                renderThreadBar={renderThreadBar}
                onOpenPanel={onOpenPanel}
                depth={depth}
                revealCommentId={linkedReply}
                maxIndentDepth={maxIndentDepth}
              />
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className={['hybrid-thread-node', `depth-${visualDepth}`].join(' ')}>
      {renderComment(comment, {
        depth,
        visualDepth,
        hasChildren,
        isSubThread,
      })}
      {hasChildren && (
        <>
          {renderThreadBar({
            comment,
            children,
            depth,
            visualDepth,
            isSubThread,
            isExpanded,
            onToggleCollapse: () => setIsExpanded((current) => !current),
            onOpenPanel: onOpenPanel ? () => onOpenPanel(commentId) : undefined,
          })}
          {isExpanded && (
            <div
              className={[
                'thread-children',
                `depth-${childVisualDepth}`,
                isSubThread ? 'thread-children-subthread' : null,
              ].filter(Boolean).join(' ')}
            >
              {collapseTail && (
                <button
                  type="button"
                  className="comment-thread-bar-pill comment-thread-bar-pill-button thread-show-earlier"
                  onClick={() => setShowAllChildren(true)}
                >
                  <ChevronDown size={12} strokeWidth={2} aria-hidden focusable={false} />
                  {t('commentThread.showEarlierReplies', {
                    count: hiddenCount,
                    defaultValue_one: 'Show {{count}} earlier reply',
                    defaultValue_other: 'Show {{count}} earlier replies',
                  })}
                </button>
              )}
              {visibleChildren.map((child) => {
                const childId = getCommentId(child);
                return (
                  <HybridThreadNode
                    key={childId ?? `${commentId}-${group.comments.indexOf(child)}`}
                    group={group}
                    comment={child}
                    getCommentId={getCommentId}
                    renderComment={renderComment}
                    renderThreadBar={renderThreadBar}
                    onOpenPanel={onOpenPanel}
                    depth={depth + 1}
                    autoCollapseAfter={autoCollapseAfter}
                    revealCommentId={linkedReply}
                    maxIndentDepth={maxIndentDepth}
                  />
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default HybridThreadNode;
