const { DataTypes } = require('sequelize');
const sequelize = require('../config/db');

const ROLES = ['super_admin', 'manager', 'employee', 'doctor', 'receptionist'];

const User = sequelize.define('User', {
  name: { type: DataTypes.STRING, allowNull: false },
  mobile: { type: DataTypes.STRING(15), allowNull: false, unique: true },
  pinHash: { type: DataTypes.STRING, allowNull: false },
  role: { type: DataTypes.ENUM(...ROLES), allowNull: false, defaultValue: 'employee' },
  active: { type: DataTypes.BOOLEAN, defaultValue: true },
}, {
  defaultScope: { attributes: { exclude: ['pinHash'] } },
  scopes: { withPin: { attributes: { include: ['pinHash'] } } },
});

const Category = sequelize.define('Category', {
  name: { type: DataTypes.STRING, allowNull: false, unique: true },
});

const Medicine = sequelize.define('Medicine', {
  name: { type: DataTypes.STRING, allowNull: false, unique: true },
  unit: { type: DataTypes.STRING, allowNull: false, defaultValue: 'Unit' },
  pack: { type: DataTypes.STRING },
  price: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  alertBelow: { type: DataTypes.INTEGER, defaultValue: 10 },
  active: { type: DataTypes.BOOLEAN, defaultValue: true },
});

const Batch = sequelize.define('Batch', {
  batchNo: { type: DataTypes.STRING, allowNull: false },
  expiry: { type: DataTypes.DATEONLY, allowNull: false },
  qty: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, validate: { min: 0 } },
  price: { type: DataTypes.DECIMAL(10, 2) },
  useFirst: { type: DataTypes.BOOLEAN, defaultValue: false },
  status: { type: DataTypes.ENUM('active', 'returned', 'disposed'), defaultValue: 'active' },
  note: { type: DataTypes.TEXT },
}, { indexes: [{ unique: true, fields: ['MedicineId', 'batchNo'] }] });

const Patient = sequelize.define('Patient', {
  code: { type: DataTypes.STRING, allowNull: false, unique: true },
  name: { type: DataTypes.STRING, allowNull: false },
  phone: { type: DataTypes.STRING(15) },
  // Filled in by reception at onboarding. All optional so the old quick-add from Pick still works.
  age: { type: DataTypes.INTEGER },
  gender: { type: DataTypes.STRING(10) },
  address: { type: DataTypes.TEXT },
  conditions: { type: DataTypes.TEXT },   // underlying medical conditions, allergies, current medicines
  concern: { type: DataTypes.TEXT },      // hair problem they came for
  referredBy: { type: DataTypes.STRING },
});

// OPD queue: one token per patient per day. Token numbers restart every day.
const QUEUE_STATUS = ['waiting', 'with_doctor', 'done', 'no_show', 'cancelled'];
const QueueToken = sequelize.define('QueueToken', {
  date: { type: DataTypes.DATEONLY, allowNull: false },
  tokenNo: { type: DataTypes.INTEGER, allowNull: false },
  priority: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'normal' }, // normal | vip
  note: { type: DataTypes.STRING },          // e.g. who referred a VIP patient
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'waiting' },
  calledAt: { type: DataTypes.DATE },
  doneAt: { type: DataTypes.DATE },
}, { indexes: [{ unique: true, fields: ['date', 'tokenNo'] }, { fields: ['date', 'status'] }] });

// Doctor's treatment plan. `details` holds the template answers (grade, diagnosis, surgical plan…).
const TreatmentPlan = sequelize.define('TreatmentPlan', {
  type: { type: DataTypes.STRING(15), allowNull: false },        // non_surgical | surgical
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'draft' }, // draft | submitted | completed | cancelled
  details: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  notes: { type: DataTypes.TEXT },
  discount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  // Amount the doctor has agreed to write off. Only the doctor (or super admin) can change it.
  waived: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  submittedAt: { type: DataTypes.DATE },
});

// One line of a plan: a procedure (PRP × 6), a medicine (Minoxidil × 2), a test, or anything else.
// It is also the staff task: the manager assigns it, staff complete sessions / dispense it.
const PlanItem = sequelize.define('PlanItem', {
  kind: { type: DataTypes.STRING(15), allowNull: false },        // procedure | medicine | test | other
  name: { type: DataTypes.STRING, allowNull: false },
  sessions: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },  // procedures
  gapDays: { type: DataTypes.INTEGER },
  qty: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },       // medicines: units to dispense
  dose: { type: DataTypes.STRING },
  frequency: { type: DataTypes.STRING },
  duration: { type: DataTypes.STRING },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 }, // line total set by doctor
  done: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },      // sessions done / units dispensed
  status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'pending' }, // pending | assigned | done
  note: { type: DataTypes.STRING },
  sort: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
});

// Every session done / medicine handed over: drives "PRP done today" etc. on the dashboard.
const PlanItemLog = sequelize.define('PlanItemLog', {
  qty: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  note: { type: DataTypes.STRING },
});

const PAY_MODES = ['cash', 'upi', 'card', 'other'];
const Payment = sequelize.define('Payment', {
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  mode: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'cash' },
  note: { type: DataTypes.STRING },
});

// A visit = one trip to the inventory by an employee (one "Confirm pickup").
const Visit = sequelize.define('Visit', {
  note: { type: DataTypes.STRING },
});

const PickItem = sequelize.define('PickItem', {
  qty: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1 } },
  unitPrice: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
});

// Stock received (manager adds) or adjusted.
const StockEntry = sequelize.define('StockEntry', {
  type: { type: DataTypes.ENUM('add', 'adjust', 'return', 'dispose'), defaultValue: 'add' },
  qty: { type: DataTypes.INTEGER, allowNull: false },
  note: { type: DataTypes.STRING },
});

Category.hasMany(Medicine); Medicine.belongsTo(Category);
Medicine.hasMany(Batch); Batch.belongsTo(Medicine);
User.hasMany(Visit); Visit.belongsTo(User);
Patient.hasMany(Visit); Visit.belongsTo(Patient);
Visit.hasMany(PickItem, { as: 'items' }); PickItem.belongsTo(Visit);
Batch.hasMany(PickItem); PickItem.belongsTo(Batch);
Medicine.hasMany(PickItem); PickItem.belongsTo(Medicine);
User.hasMany(StockEntry); StockEntry.belongsTo(User);
Batch.hasMany(StockEntry); StockEntry.belongsTo(Batch);

Patient.hasMany(QueueToken); QueueToken.belongsTo(Patient);
QueueToken.belongsTo(User, { as: 'createdBy', foreignKey: 'CreatedById' });
Patient.hasMany(TreatmentPlan); TreatmentPlan.belongsTo(Patient);
QueueToken.hasOne(TreatmentPlan); TreatmentPlan.belongsTo(QueueToken);
TreatmentPlan.belongsTo(User, { as: 'doctor', foreignKey: 'DoctorId' });
TreatmentPlan.hasMany(PlanItem, { as: 'items', onDelete: 'CASCADE' }); PlanItem.belongsTo(TreatmentPlan);
PlanItem.belongsTo(Medicine);
PlanItem.belongsTo(User, { as: 'assignee', foreignKey: 'AssigneeId' });
PlanItem.hasMany(PlanItemLog, { as: 'logs' }); PlanItemLog.belongsTo(PlanItem);
PlanItemLog.belongsTo(User); PlanItemLog.belongsTo(Visit);
TreatmentPlan.hasMany(Payment, { as: 'payments' }); Payment.belongsTo(TreatmentPlan);
Payment.belongsTo(Patient); Payment.belongsTo(User);

module.exports = {
  sequelize, ROLES, QUEUE_STATUS, PAY_MODES,
  User, Category, Medicine, Batch, Patient, Visit, PickItem, StockEntry,
  QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment,
};
