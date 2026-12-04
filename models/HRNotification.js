const mongoose = require('mongoose');

const hrNotificationSchema = new mongoose.Schema(
  {
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true
    },
    type: {
      type: String,
      enum: ['BREAK_OVERTIME', 'SYSTEM'],
      default: 'BREAK_OVERTIME',
      index: true
    },
    category: {
      type: String,
      default: 'attendance',
      index: true
    },
    title: {
      type: String,
      required: true,
      trim: true
    },
    message: {
      type: String,
      required: true,
      trim: true
    },
    attendance: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Attendance',
      default: null,
      index: true
    },
    employee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Employee',
      default: null,
      index: true
    },
    employeeId: {
      type: String,
      default: '',
      trim: true
    },
    employeeName: {
      type: String,
      default: '',
      trim: true
    },
    department: {
      type: String,
      default: '',
      trim: true
    },
    breakId: {
      type: String,
      default: '',
      trim: true
    },
    breakType: {
      type: String,
      default: '',
      trim: true
    },
    breakLabel: {
      type: String,
      default: '',
      trim: true
    },
    allowedMinutes: {
      type: Number,
      default: 15,
      min: 0
    },
    actualMinutes: {
      type: Number,
      default: 0,
      min: 0
    },
    overtimeMinutes: {
      type: Number,
      default: 0,
      min: 0
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'ENDED'],
      default: 'ACTIVE'
    },
    startedAt: {
      type: Date,
      default: null
    },
    endedAt: {
      type: Date,
      default: null
    },
    triggeredAt: {
      type: Date,
      default: Date.now,
      index: true
    },
    routeTarget: {
      type: String,
      default: 'attendance'
    },
    readBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: []
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    }
  },
  {
    timestamps: true
  }
);

hrNotificationSchema.index({ triggeredAt: -1, createdAt: -1 });

module.exports = mongoose.model('HRNotification', hrNotificationSchema);
