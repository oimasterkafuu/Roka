import type { FeedPost, FeedComment } from '../types';
import { inspectContent } from './content-policy';
import { SecurityAuditStore } from './security-audit';
import { redactAuditUrls } from './chat-moderation';
import { inspectUsername } from './username-policy';

export const publicationWarning = (text: string, confirmed: unknown, registration = false) => {
  if (confirmed === true || !(registration ? inspectUsername(text) : inspectContent(text)).violated) return;
  return {
    code: 'warning_required' as const,
    error: registration
      ? '该用户名可能触犯社区规则，继续注册可能导致封号处理。是否继续？'
      : '该内容可能触犯社区规则，继续发送可能导致封号处理。是否继续？',
  };
};

// Called only after a successful create/edit. No scan, cursor or timer.
export class ContentSecurityService {
  constructor(private readonly audit: SecurityAuditStore) {}
  reviewPost(post: FeedPost, editor = post.author): Promise<void> {
    return this.review(
      'post',
      post.id,
      undefined,
      editor,
      post.text,
      post.editedAt ?? post.time,
      post.author,
    );
  }
  reviewComment(postId: string, comment: FeedComment): Promise<void> {
    return this.review('comment', postId, comment.id, comment.author, comment.text, comment.time);
  }
  async reviewChat(username: string, room: string, gameId: string | undefined, text: string): Promise<void> {
    if (!inspectContent(text).violated) return;
    await this.audit.record({
      type: 'chat_manual_review',
      action: 'flag_for_review',
      reason: '公开聊天命中，待人工复核',
      username,
      chat: { room, gameId, text: redactAuditUrls(text) },
    });
  }
  private async review(
    kind: 'post' | 'comment',
    postId: string,
    commentId: string | undefined,
    username: string,
    text: string,
    versionTime: number,
    author = username,
  ): Promise<void> {
    const inspection = inspectContent(text);
    if (!inspection.violated) return;
    const safeText = redactAuditUrls(text);
    await this.audit.record({
      at: Date.now(),
      type: 'content_manual_review',
      action: 'flag_for_review',
      reason: '动态/评论内容命中，待人工复核',
      username,
      content: {
        kind,
        postId,
        commentId,
        versionTime,
        author,
        terms: inspectContent(safeText).terms,
        text: safeText,
      },
    });
  }
}
