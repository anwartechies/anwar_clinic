// Permanent, readable patient IDs: NG-PAT01-2612-0042-7
//   NG    clinic prefix (PATIENT_ID_PREFIX)     PAT01  branch (BRANCH_CODE)
//   2612  year+month of first visit (IST)       0042   running number per branch per month
//   7     Luhn check digit over YYMM+SEQ, so a mistyped ID is rejected instead of finding someone else.
const env = require('../config/env');
const { sequelize } = require('../models');
const { todayStr } = require('./dates');

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

const yymmOf = (dateStr) => dateStr.slice(2, 4) + dateStr.slice(5, 7);
const PATTERN = /^([A-Z]{2,6})-([A-Z0-9]{2,8})-(\d{4})-(\d{4,6})-(\d)$/;

function format(yymm, seq, prefix = env.idPrefix, branch = env.branch) {
  const s = String(seq).padStart(4, '0');
  return `${prefix}-${branch}-${yymm}-${s}-${luhn(yymm + s)}`;
}

// { ok, id } for something that looks like a patient ID; null if it doesn't look like one at all.
function check(input) {
  const id = String(input || '').trim().toUpperCase();
  const m = PATTERN.exec(id);
  if (!m) return null;
  return { id, ok: luhn(m[3] + m[4]) === Number(m[5]) };
}

// Atomic: INSERT … ON CONFLICT DO UPDATE takes a row lock, so concurrent callers get distinct numbers.
async function next(t, dateStr = todayStr()) {
  const yymm = yymmOf(dateStr);
  const scope = `${env.idPrefix}-${env.branch}-${yymm}`;
  const table = `"${env.db.schema.replace(/"/g, '')}"."IdSequences"`;
  const [rows] = await sequelize.query(
    `INSERT INTO ${table} (scope, last) VALUES (:scope, 1)
     ON CONFLICT (scope) DO UPDATE SET last = ${table}.last + 1 RETURNING last`,
    { replacements: { scope }, transaction: t },
  );
  return format(yymm, rows[0].last);
}

module.exports = { luhn, format, check, next, yymmOf };
