/**
 * Standard API Response Utility
 */

const sendSuccess = (res, message = 'Success', data = null, statusCode = 200, pagination = null) => {
  // Gracefully handle swapped arguments (data passed as 2nd arg, message string as 3rd arg)
  if (typeof message !== 'string' && typeof data === 'string') {
    const temp = message;
    message = data;
    data = temp;
  }

  const response = {
    success: true,
    message: typeof message === 'string' ? message : 'Success',
    data: data !== null ? data : []
  };

  if (pagination) {
    response.pagination = pagination;
  }

  return res.status(statusCode).json(response);
};

const sendError = (res, message = 'Something went wrong', error = null, statusCode = 500, code = null) => {
  const response = {
    success: false,
    message,
    error: error !== null ? error : null
  };

  if (code) {
    response.code = code;
  }

  return res.status(statusCode).json(response);
};

const sendValidationError = (res, errors = [], message = 'Validation failed') => {
  return res.status(422).json({
    success: false,
    message,
    errors
  });
};

module.exports = {
  sendSuccess,
  sendError,
  sendValidationError
};
