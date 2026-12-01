const mongoose = require('mongoose');

/**
 * A comment on a staff daily work update.
 * HR / Super Admin leave feedback; the staff member who owns the update can
 * reply (only after HR has commented). `parentId` threads a reply to a comment.
 */
const dailyUpdateCommentSchema = new mongoose.Schema(
  {
    dailyUpdate: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DailyUpdate',
      required: [true, 'Daily update reference is required'],
      index: true
    },
    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DailyUpdateComment',
      default: null
    },
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Comment author is required']
    },
    authorRole: {
      type: String,
      enum: ['HR', 'SUPER_ADMIN', 'STAFF'],
      required: true
    },
    authorName: {
      type: String,
      trim: true,
      default: ''
    },
    text: {
      type: String,
      required: [true, 'Comment text is required'],
      trim: true,
      minlength: [1, 'Comment text is required'],
      maxlength: [2000, 'Comment cannot exceed 2000 characters']
    },
    editedAt: {
      type: Date,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false
    }
  },
  { timestamps: true }
);

dailyUpdateCommentSchema.index({ dailyUpdate: 1, isDeleted: 1, createdAt: 1 });

module.exports = mongoose.model('DailyUpdateComment', dailyUpdateCommentSchema);
