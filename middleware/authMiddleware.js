const User = require('../models/User');
const Employee = require('../models/Employee');
const { verifyAccessToken, getTokenRejection } = require('../utils/jwt');
const { sendError } = require('../utils/response');

/**
 * Authentication Middleware
 * Validates JWT access token and attaches authenticated user (and employee profile if STAFF) to req
 */
const authMiddleware = async (req, res, next) => {
  try {
    let token;
    const authHeader = req.headers.authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }

    if (!token) {
      return sendError(res, 'Access denied. No authorization token provided.', null, 401);
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return sendError(res, 'Authorization token expired. Please login again.', null, 401);
      }
      return sendError(res, 'Invalid authorization token.', null, 401);
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      const rejection = getTokenRejection(decoded, null);
      return sendError(res, rejection.message, null, rejection.status, rejection.code);
    }

    // If STAFF, load linked employee record so status & deletion checks run before tv/scope checks
    let employee = null;
    if (user.role === 'STAFF') {
      employee = await Employee.findOne({ user: user._id });
      if (!employee && user.email) {
        employee = await Employee.findOne({ email: user.email.toLowerCase().trim() });
        if (employee && !employee.user) {
          employee.user = user._id;
          await employee.save();
        }
      }
    }

    const rejection = getTokenRejection(decoded, user, { employee: user.role === 'STAFF' ? employee : undefined });
    if (rejection) {
      if (
        user.role === 'STAFF' &&
        rejection.code === 'ACCOUNT_DEACTIVATED' &&
        user.isActive
      ) {
        await User.findByIdAndUpdate(user._id, {
          isActive: false,
          refreshToken: null,
          $inc: { tokenVersion: 1 }
        });
      }
      return sendError(res, rejection.message, null, rejection.status, rejection.code);
    }

    // Attach user (and active employee for STAFF) to request
    req.user = user;
    if (user.role === 'STAFF') {
      req.employee = employee;
    }

    next();
  } catch (error) {
    return sendError(res, 'Authentication failed.', error.message, 401);
  }
};

module.exports = authMiddleware;
