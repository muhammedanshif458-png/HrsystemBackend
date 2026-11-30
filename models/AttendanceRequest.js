const mongoose = require('mongoose');

const attendanceRequestSchema = new mongoose.Schema(
  {
    employee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Employee',
      required: [true, 'Employee reference is required']
    },
    requestType: {
      type: String,
      enum: {
        values: ['CORRECTION', 'REGULARISATION'],
        message: '{VALUE} is not a valid request type'
      },
      required: [true, 'Request type is required']
    },
    date: {
      type: String, // 'YYYY-MM-DD'
      required: [true, 'Date is required']
    },
    checkInTime: {
      type: String,
      default: null
    },
    checkOutTime: {
      type: String,
      default: null
    },
    reason: {
      type: String,
      required: [true, 'Reason is required'],
      trim: true
    },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING'
    },
    resolvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    resolvedAt: {
      type: Date,
      default: null
    },
    rejectionReason: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

attendanceRequestSchema.index({ employee: 1, date: 1 });
attendanceRequestSchema.index({ status: 1 });

module.exports = mongoose.model('AttendanceRequest', attendanceRequestSchema);
