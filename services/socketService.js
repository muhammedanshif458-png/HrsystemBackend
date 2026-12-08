const { Server: SocketIOServer } = require('socket.io');
const jwt = require('jsonwebtoken');
const { verifyAccessToken, getTokenRejection } = require('../utils/jwt');
const env = require('../config/env');
const User = require('../models/User');
const Employee = require('../models/Employee');
const logger = require('../utils/logger');

let io = null;

class SocketService {
  /**
   * Initialize Socket.IO instance on an HTTP server
   */
  initSocket(httpServer, corsOptions = {}) {
    io = new SocketIOServer(httpServer, {
      cors: {
        origin: corsOptions.origin || '*',
        credentials: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: corsOptions.allowedHeaders || ['Content-Type', 'Authorization', 'Accept', 'Origin']
      },
      pingTimeout: 30000,
      pingInterval: 15000
    });

    // Lazy load chatService to avoid circular dependency
    const getChatService = () => require('./chatService');

    // Authentication middleware
    io.use(async (socket, next) => {
      try {
        const rawToken =
          socket.handshake.auth?.token ||
          socket.handshake.headers?.authorization ||
          socket.handshake.query?.token;

        if (!rawToken) {
          return next(new Error('Authentication error: Missing token'));
        }

        const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
        const decoded = verifyAccessToken(token);

        const user = await User.findById(decoded.id).select('+role');
        // Same rules as REST: rejects inactive users, revoked tokens, and
        // temporary password_change_only sessions.
        const rejection = getTokenRejection(decoded, user);
        if (rejection) {
          return next(new Error(`Authentication error: ${rejection.message}`));
        }

        socket.user = user;

        if (user.role === 'STAFF') {
          const employee = await Employee.findOne({ user: user._id, isDeleted: { $ne: true } })
            || (user.email ? await Employee.findOne({ email: user.email.toLowerCase().trim(), isDeleted: { $ne: true } }) : null);
          if (!employee || !['ACTIVE', 'ON_LEAVE'].includes(employee.status)) {
            return next(new Error('Authentication error: Staff profile inactive or not found (ACCOUNT_DEACTIVATED)'));
          }
          socket.employee = employee;
          socket.staffId = employee._id.toString();
          socket.employeeId = employee.employeeId ? String(employee.employeeId).toUpperCase() : null;
          socket.departmentKey = getChatService().normalizeDeptKey(employee.department);
        }

        next();
      } catch (err) {
        logger.warn(`Socket authentication failed: ${err.message}`);
        return next(new Error(`Authentication error: ${err.message}`));
      }
    });

    // Connection handler
    io.on('connection', (socket) => {
      const user = socket.user;
      const role = user.role;
      const chatService = getChatService();

      // Automatically join authorized staff member's department room
      if (role === 'STAFF' && socket.departmentKey) {
        const room = `department:${socket.departmentKey}`;
        socket.join(room);
        socket.emit('joined_room', {
          departmentKey: socket.departmentKey,
          room,
          autoJoined: true
        });
      }

      // Automatically join authenticated HR and Super Admin to hr_notifications room
      if (role === 'HR' || role === 'SUPER_ADMIN') {
        socket.join('hr_notifications');
        socket.emit('joined_room', {
          room: 'hr_notifications',
          autoJoined: true
        });
      }

      socket.join('company');
      socket.emit('joined_room', { conversationType: 'COMPANY', conversationId: 'company', room: 'company', autoJoined: true });

      const userRoom = `user:${user._id.toString()}`;
      socket.join(userRoom);
      socket.emit('joined_room', { room: userRoom, autoJoined: true });

      if (socket.staffId) {
        const staffRoom = `staff:${socket.staffId}`;
        socket.join(staffRoom);
        socket.emit('joined_room', { staffId: socket.staffId, room: staffRoom, autoJoined: true });
      }
      if (socket.employeeId) {
        socket.join(`staff_code:${socket.employeeId}`);
      }

      // Explicit join_hr_notifications request
      socket.on('join_hr_notifications', (_data, callback) => {
        try {
          if (role !== 'HR' && role !== 'SUPER_ADMIN') {
            const errMessage = 'Unauthorized: Only HR or Admin can join hr_notifications';
            if (typeof callback === 'function') callback({ success: false, error: errMessage });
            return socket.emit('error', { message: errMessage });
          }
          socket.join('hr_notifications');
          if (typeof callback === 'function') callback({ success: true, room: 'hr_notifications' });
          socket.emit('joined_room', { room: 'hr_notifications' });
        } catch (err) {
          if (typeof callback === 'function') callback({ success: false, error: err.message });
          socket.emit('error', { message: err.message });
        }
      });

      // Explicit join_department request (HR switching departments or staff joining)
      socket.on('join_department', ({ departmentKey }, callback) => {
        try {
          if (socket.isInvalidated) {
            throw new Error('Account deactivated. Session has been invalidated.');
          }
          const canonicalKey = chatService.normalizeDeptKey(departmentKey);
          if (!canonicalKey) {
            throw new Error('Valid department key is required');
          }

          if (role === 'STAFF' && canonicalKey !== socket.departmentKey) {
            const errMessage = `Unauthorized: You can only join your authorized department chat (${socket.departmentKey})`;
            if (typeof callback === 'function') callback({ success: false, error: errMessage });
            return socket.emit('error', { message: errMessage });
          }

          const room = `department:${canonicalKey}`;
          socket.join(room);

          if (typeof callback === 'function') {
            callback({ success: true, departmentKey: canonicalKey, room });
          }
          socket.emit('joined_room', { departmentKey: canonicalKey, room });
        } catch (err) {
          if (typeof callback === 'function') callback({ success: false, error: err.message });
          socket.emit('error', { message: err.message });
        }
      });

      // Send message via Socket.IO
      socket.on('send_message', async (data, callback) => {
        try {
          if (socket.isInvalidated) {
            throw new Error('Account deactivated. Session has been invalidated.');
          }
          if (String(data?.conversationType || '').toUpperCase() === 'COMPANY' || data?.conversationId === 'company') {
            const savedMsg = await chatService.sendCompanyMessage(data?.text || data?.message, user, { clientMessageId: data?.clientMessageId || data?.tempId });
            if (typeof callback === 'function') callback({ success: true, data: savedMsg });
            return;
          }
          let targetDeptKey = data?.departmentKey || data?.deptKey;
          if (role === 'STAFF') {
            targetDeptKey = socket.departmentKey;
          } else {
            targetDeptKey = chatService.normalizeDeptKey(targetDeptKey);
          }

          if (!targetDeptKey) {
            throw new Error('Department key is required to send message');
          }

          if (role === 'STAFF' && targetDeptKey !== socket.departmentKey) {
            throw new Error(`Unauthorized to send messages to ${targetDeptKey}`);
          }

          const text = data?.text || data?.message;
          const savedMsg = await chatService.sendDepartmentMessage(
            targetDeptKey,
            text,
            user,
            null,
            { clientMessageId: data?.clientMessageId || data?.tempId }
          );

          if (typeof callback === 'function') {
            callback({ success: true, data: savedMsg });
          }
        } catch (err) {
          if (typeof callback === 'function') {
            callback({ success: false, error: err.message });
          } else {
            socket.emit('error', { message: err.message });
          }
        }
      });

      // Leave department room
      socket.on('leave_department', ({ departmentKey }, callback) => {
        const canonicalKey = chatService.normalizeDeptKey(departmentKey);
        socket.leave(`department:${canonicalKey}`);
        if (typeof callback === 'function') {
          callback({ success: true, departmentKey: canonicalKey });
        }
      });

      socket.on('disconnect', () => {
        // Handled cleanly
      });
    });

    return io;
  }

  /**
   * Broadcast a newly persisted message to the canonical department room and HR notifications room
   */
  emitNewMessage(deptKey, formattedMessage) {
    if (!io) return;
    const room = `department:${deptKey}`;
    // Broadcast to department room and hr_notifications with native Socket.IO deduplication
    io.to(room).to('hr_notifications').emit('new_message', formattedMessage);
    io.to(room).to('hr_notifications').emit('message_received', formattedMessage);
  }

  /**
   * Broadcast message deletion event to the canonical department room and HR notifications room
   */
  emitMessageDeleted(deptKey, data) {
    if (!io) return;
    const room = `department:${deptKey}`;
    io.to(room).to('hr_notifications').emit('message_deleted', data);
  }

  /**
   * Broadcast leave applied event to authenticated HR users
   */
  emitLeaveApplied(leaveData) {
    if (!io) return;
    io.to('hr_notifications').emit('leave_applied', leaveData);
  }

  /**
   * Broadcast leave cancelled event to authenticated HR users
   */
  emitLeaveCancelled(leaveData) {
    if (!io) return;
    io.to('hr_notifications').emit('leave_cancelled', leaveData);
  }

  /**
   * Broadcast task completed event to authenticated HR users
   */
  emitTaskCompleted(taskData) {
    if (!io) return;
    io.to('hr_notifications').emit('task_completed', taskData);
  }

  /**
   * Broadcast deduplicated break overtime alert to authenticated HR users
   */
  emitBreakOvertime(notificationData) {
    if (!io || !notificationData) return;
    io.to('hr_notifications').emit('break_overtime', notificationData);
    io.to('hr_notifications').emit('hr_notification', notificationData);
  }

  /**
   * Broadcast shift/attendance state changes to all active sessions for that user
   * and to HR dashboards monitoring daily attendance.
   */
  emitShiftUpdated(userId, shiftData) {
    if (!io || !shiftData) return;
    if (userId) {
      io.to(`user:${userId.toString()}`).emit('shift_updated', shiftData);
    }
    io.to('hr_notifications').emit('attendance_updated', shiftData);
  }

  emitCompanyNewMessage(message) {
    if (!io) return;
    io.to('company').emit('new_message', message);
    io.to('company').emit('message_received', message);
  }

  emitCompanyMessageDeleted(_key, data) {
    if (!io) return;
    io.to('company').emit('message_deleted', data);
  }

  /**
   * Immediately notify and disconnect all active Socket.IO sessions belonging to a deleted/deactivated staff member.
   * Targets sockets strictly by staffId (Mongo ObjectId), never by email or display name.
   */
  invalidateStaffSession({
    staffId,
    employeeId = null,
    action = 'deleted',
    reason = 'Your account has been deactivated. Please contact HR.'
  } = {}) {
    if (!io || !staffId) return { invalidatedSockets: 0 };

    const targetStaffId = String(staffId).trim();
    const targetEmpCode = employeeId ? String(employeeId).trim().toUpperCase() : null;
    if (!targetStaffId) return { invalidatedSockets: 0 };

    const payload = {
      code: 'ACCOUNT_DEACTIVATED',
      event: 'account_deactivated',
      staffId: targetStaffId,
      employeeId: targetEmpCode || targetStaffId,
      action,
      message: reason,
      timestamp: new Date().toISOString()
    };

    const matchedSockets = [];
    for (const socket of io.sockets.sockets.values()) {
      const socketStaffId = socket.staffId || socket.employee?._id?.toString() || null;
      if (socketStaffId && socketStaffId === targetStaffId) {
        matchedSockets.push(socket);
      }
    }

    for (const socket of matchedSockets) {
      socket.isInvalidated = true;
      socket.emit('account_deactivated', payload);
    }

    if (matchedSockets.length > 0) {
      // Allow the deactivation payload frame to flush over the wire before closing transport.
      const timer = setTimeout(() => {
        for (const socket of matchedSockets) {
          try {
            if (socket.connected) {
              socket.disconnect(true);
            }
          } catch (_) {
            // Ignore disconnect errors if client already closed
          }
        }
      }, 50);
      if (typeof timer.unref === 'function') timer.unref();
    }

    return { invalidatedSockets: matchedSockets.length };
  }

  /**
   * Get the current Socket.IO server instance
   */
  getIO() {
    return io;
  }
}

module.exports = new SocketService();
