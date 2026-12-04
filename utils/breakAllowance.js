const { getBreakCategory } = require('../validators/staffValidator');

const BREAK_ALLOWANCE_CONFIG = {
  TEA_BREAK_1: {
    category: 'TEA_BREAK_1',
    breakLabel: 'Tea Break 1',
    allowedMinutes: 15
  },
  TEA_BREAK_2: {
    category: 'TEA_BREAK_2',
    breakLabel: 'Tea Break 2',
    allowedMinutes: 15
  },
  LUNCH_BREAK: {
    category: 'LUNCH_BREAK',
    breakLabel: 'Lunch Break',
    allowedMinutes: 30
  }
};

const MIN_BREAK_ALLOWANCE_MINUTES = 15;

/**
 * Returns canonical break label & allotted duration in minutes (15m tea / 30m lunch).
 */
function getBreakAllowanceConfig(breakType) {
  const category = getBreakCategory(breakType);
  if (category && BREAK_ALLOWANCE_CONFIG[category]) {
    return BREAK_ALLOWANCE_CONFIG[category];
  }
  const lower = String(breakType || '').trim().toLowerCase();
  if (lower.includes('lunch')) {
    return {
      category: 'LUNCH_BREAK',
      breakLabel: 'Lunch Break',
      allowedMinutes: 30
    };
  }
  return {
    category: category || 'TEA_BREAK_1',
    breakLabel: String(breakType || '').trim() || 'Break',
    allowedMinutes: 15
  };
}

module.exports = {
  BREAK_ALLOWANCE_CONFIG,
  MIN_BREAK_ALLOWANCE_MINUTES,
  getBreakAllowanceConfig
};
