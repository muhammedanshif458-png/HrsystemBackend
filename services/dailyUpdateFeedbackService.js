const mongoose = require('mongoose');
const DailyUpdate = require('../models/DailyUpdate');
const DailyUpdateComment = require('../models/DailyUpdateComment');
const Employee = require('../models/Employee');
const { AppError } = require('../middleware/errorMiddleware');

const HR_ROLES = ['HR', 'SUPER_ADMIN'];
const REVIEW_STATUSES = ['PENDING', 'REVIEWED'];

const displayName = (user) =>
  `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || '';

const formatComment = (c) => ({
  id: String(c._id),
  _id: c._id,
  dailyUpdateId: String(c.dailyUpdate),
  parentId: c.parentId ? String(c.parentId) : null,
  text: c.isDeleted ? 'This message was deleted' : c.text,
  isDeleted: Boolean(c.isDeleted),
  authorId: String(c.author),
  authorName: c.authorName || '',
  authorRole: c.authorRole,
  isFromHR: HR_ROLES.includes(c.authorRole),
  isEdited: Boolean(c.editedAt),
  editedAt: c.editedAt || null,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt
});

/** Normalises ?reviewStatus=reviewed|PENDING to the enum value, or null. */
const parseReviewStatus = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const v = String(value).trim().toUpperCase();
  if (v === 'ALL') return null;
  if (!REVIEW_STATUSES.includes(v)) {
    throw new AppError(`Invalid reviewStatus '${value}'. Allowed: PENDING, REVIEWED`, 422);
  }
  return v;
};

/** Number of HR comments the staff member has not seen yet. */
const unreadFor = (update, comments) => {
  const seen = update.staffLastSeenAt ? new Date(update.staffLastSeenAt).getTime() : 0;
  return comments.filter((c) => HR_ROLES.includes(c.authorRole) && new Date(c.createdAt).getTime() > seen).length;
};

class DailyUpdateFeedbackService {
  /**
   * Adds review status, comments, comment counts and the unread HR feedback
   * count to formatted updates (one query for all comments of the page).
   * `rawUpdates` are the lean/plain docs (for staffLastSeenAt etc.).
   */
  async attachFeedback(formatted, rawUpdates, { includeComments = true } = {}) {
    if (!formatted.length) return formatted;
    const ids = rawUpdates.map((u) => u._id);
    const comments = await DailyUpdateComment.find({ dailyUpdate: { $in: ids }, isDeleted: false })
      .sort({ createdAt: 1 })
      .lean();
    const byUpdate = new Map();
    for (const c of comments) {
      const key = String(c.dailyUpdate);
      if (!byUpdate.has(key)) byUpdate.set(key, []);
      byUpdate.get(key).push(c);
    }
    return formatted.map((f, i) => {
      const raw = rawUpdates[i];
      const list = byUpdate.get(String(raw._id)) || [];
      const hrComments = list.filter((c) => HR_ROLES.includes(c.authorRole));
      const out = {
        ...f,
        reviewStatus: raw.reviewStatus || 'PENDING',
        reviewedAt: raw.reviewedAt || null,
        reviewedBy: raw.reviewedBy ? String(raw.reviewedBy) : null,
        commentCount: list.length,
        hrCommentCount: hrComments.length,
        unreadFeedbackCount: unreadFor(raw, list),
        canReply: hrComments.length > 0,
        lastFeedbackAt: hrComments.length ? hrComments[hrComments.length - 1].createdAt : null
      };
      if (includeComments) out.comments = list.map(formatComment);
      return out;
    });
  }

  async _employeeFor(user) {
    let employee = await Employee.findOne({ user: user._id });
    if (!employee && user.email) {
      employee = await Employee.findOne({ email: user.email.toLowerCase().trim() });
    }
    if (!employee) {
      throw new AppError('No employee profile associated with this account. Please contact HR.', 404);
    }
    return employee;
  }

  async _loadUpdate(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid daily update ID format', 400);
    }
    const update = await DailyUpdate.findOne({ _id: id, isDeleted: false });
    if (!update) throw new AppError('Daily update not found', 404);
    return update;
  }

  /** Loads an update and checks it belongs to the signed-in staff member. */
  async _loadOwnUpdate(user, id) {
    const [employee, update] = await Promise.all([this._employeeFor(user), this._loadUpdate(id)]);
    if (String(update.employee) !== String(employee._id)) {
      throw new AppError('Forbidden: You can only access your own daily work updates', 403);
    }
    return update;
  }

  async _listComments(updateId) {
    const comments = await DailyUpdateComment.find({ dailyUpdate: updateId })
      .sort({ createdAt: 1 })
      .lean();
    return comments.map(formatComment);
  }

  async _validateParent(updateId, parentId) {
    if (parentId === undefined || parentId === null || parentId === '') return null;
    if (!mongoose.Types.ObjectId.isValid(parentId)) {
      throw new AppError('Invalid parentId format', 400);
    }
    const parent = await DailyUpdateComment.findOne({ _id: parentId, isDeleted: false });
    if (!parent || String(parent.dailyUpdate) !== String(updateId)) {
      throw new AppError('Parent comment not found on this daily update', 404);
    }
    return parent._id;
  }

  _cleanText(text) {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t) throw new AppError('Comment text is required', 422);
    if (t.length > 2000) throw new AppError('Comment cannot exceed 2000 characters', 422);
    return t;
  }

  async _loadOwnComment(user, updateId, commentId, { allowSuperAdminOverride = false } = {}) {
    if (!mongoose.Types.ObjectId.isValid(commentId)) {
      throw new AppError('Invalid comment ID format', 400);
    }
    const comment = await DailyUpdateComment.findOne({ _id: commentId, isDeleted: false });
    if (!comment || String(comment.dailyUpdate) !== String(updateId)) {
      throw new AppError('Comment not found', 404);
    }
    const isAuthor = String(comment.author) === String(user._id);
    const superAdminOnHr = allowSuperAdminOverride && user.role === 'SUPER_ADMIN' && HR_ROLES.includes(comment.authorRole);
    if (!isAuthor && !superAdminOnHr) {
      throw new AppError('Forbidden: You can only change your own comments', 403);
    }
    return comment;
  }

  // ── STAFF ────────────────────────────────────────────────────────────────

  async staffGetComments(user, updateId) {
    const update = await this._loadOwnUpdate(user, updateId);
    return this._listComments(update._id);
  }

  async staffReply(user, updateId, { text, parentId } = {}) {
    const update = await this._loadOwnUpdate(user, updateId);
    const cleanText = this._cleanText(text);
    const hasHrComment = await DailyUpdateComment.exists({
      dailyUpdate: update._id,
      isDeleted: false,
      authorRole: { $in: HR_ROLES }
    });
    if (!hasHrComment) {
      throw new AppError('You can reply only after HR has commented on this update.', 403);
    }
    const parent = await this._validateParent(update._id, parentId);
    const comment = await DailyUpdateComment.create({
      dailyUpdate: update._id,
      parentId: parent,
      author: user._id,
      authorRole: 'STAFF',
      authorName: displayName(user),
      text: cleanText
    });
    return formatComment(comment.toObject());
  }

  async staffEditReply(user, updateId, commentId, { text } = {}) {
    const update = await this._loadOwnUpdate(user, updateId);
    const comment = await this._loadOwnComment(user, update._id, commentId);
    comment.text = this._cleanText(text);
    comment.editedAt = new Date();
    await comment.save();
    return formatComment(comment.toObject());
  }

  async staffDeleteReply(user, updateId, commentId) {
    const update = await this._loadOwnUpdate(user, updateId);
    const comment = await this._loadOwnComment(user, update._id, commentId);
    comment.isDeleted = true;
    await comment.save();
    return { id: String(comment._id), deleted: true };
  }

  async staffMarkFeedbackSeen(user, updateId) {
    const update = await this._loadOwnUpdate(user, updateId);
    update.staffLastSeenAt = new Date();
    await update.save();
    return { id: String(update._id), unreadFeedbackCount: 0, seenAt: update.staffLastSeenAt };
  }

  async staffSummary(user) {
    const employee = await this._employeeFor(user);
    const updates = await DailyUpdate.find({ employee: employee._id, isDeleted: false })
      .select('_id reviewStatus staffLastSeenAt date')
      .lean();
    const comments = updates.length
      ? await DailyUpdateComment.find({
        dailyUpdate: { $in: updates.map((u) => u._id) },
        isDeleted: false,
        authorRole: { $in: HR_ROLES }
      }).select('dailyUpdate authorRole createdAt').lean()
      : [];
    const byUpdate = new Map();
    for (const c of comments) {
      const key = String(c.dailyUpdate);
      if (!byUpdate.has(key)) byUpdate.set(key, []);
      byUpdate.get(key).push(c);
    }
    let unreadFeedback = 0;
    let updatesWithUnreadFeedback = 0;
    let lastFeedbackAt = null;
    for (const u of updates) {
      const list = byUpdate.get(String(u._id)) || [];
      const n = unreadFor(u, list);
      unreadFeedback += n;
      if (n > 0) updatesWithUnreadFeedback += 1;
      for (const c of list) {
        if (!lastFeedbackAt || c.createdAt > lastFeedbackAt) lastFeedbackAt = c.createdAt;
      }
    }
    const pending = updates.filter((u) => (u.reviewStatus || 'PENDING') === 'PENDING').length;
    const reviewed = updates.filter((u) => u.reviewStatus === 'REVIEWED').length;
    return {
      total: updates.length,
      pending,
      reviewed,
      newFeedback: unreadFeedback,
      // Keep the original names in place for existing dashboard clients.
      totalUpdates: updates.length,
      unreadFeedback,
      updatesWithUnreadFeedback,
      lastFeedbackAt
    };
  }

  /** Returns the authenticated staff member's unread HR feedback badge count. */
  async staffUnreadFeedbackCount(user) {
    const summary = await this.staffSummary(user);
    return { unreadFeedbackCount: summary.newFeedback };
  }

  // ── HR / SUPER ADMIN ─────────────────────────────────────────────────────

  async hrGetComments(updateId) {
    const update = await this._loadUpdate(updateId);
    return this._listComments(update._id);
  }

  /** HR comment; marks the update REVIEWED if it was still pending. */
  async hrComment(user, updateId, { text, parentId } = {}) {
    const update = await this._loadUpdate(updateId);
    const cleanText = this._cleanText(text);
    const parent = await this._validateParent(update._id, parentId);
    const comment = await DailyUpdateComment.create({
      dailyUpdate: update._id,
      parentId: parent,
      author: user._id,
      authorRole: user.role === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'HR',
      authorName: displayName(user),
      text: cleanText
    });
    if (update.reviewStatus !== 'REVIEWED') {
      update.reviewStatus = 'REVIEWED';
      update.reviewedBy = user._id;
      update.reviewedAt = new Date();
      await update.save();
    }
    return formatComment(comment.toObject());
  }

  async hrEditComment(user, updateId, commentId, { text } = {}) {
    const update = await this._loadUpdate(updateId);
    const comment = await this._loadOwnComment(user, update._id, commentId);
    comment.text = this._cleanText(text);
    comment.editedAt = new Date();
    await comment.save();
    return formatComment(comment.toObject());
  }

  async hrDeleteComment(user, updateId, commentId) {
    const update = await this._loadUpdate(updateId);
    const comment = await this._loadOwnComment(user, update._id, commentId, { allowSuperAdminOverride: true });
    comment.isDeleted = true;
    await comment.save();
    return { id: String(comment._id), deleted: true };
  }

  async hrSetReviewStatus(user, updateId, status) {
    const update = await this._loadUpdate(updateId);
    const value = parseReviewStatus(status);
    if (!value) throw new AppError('status is required (PENDING or REVIEWED)', 422);
    update.reviewStatus = value;
    update.reviewedBy = value === 'REVIEWED' ? user._id : null;
    update.reviewedAt = value === 'REVIEWED' ? new Date() : null;
    await update.save();
    return { id: String(update._id), reviewStatus: update.reviewStatus, reviewedAt: update.reviewedAt };
  }
}

const service = new DailyUpdateFeedbackService();
service.parseReviewStatus = parseReviewStatus;
service.formatComment = formatComment;
module.exports = service;
