// Database-level enforcement: surgical plans, dues and surgical payments are doctor-only;
// reception may write non-surgical (pay-in-full) plans.
// The API tells Postgres who is acting with SET LOCAL stockroom.role (transaction-scoped).
// Triggers then reject, inside the database, any insert/update of money fields by other roles,
// so a bug in the API (or a hand-written query) cannot bypass the rule.
const env = require('../config/env');
const { sequelize } = require('../models');

const S = `"${env.db.schema.replace(/"/g, '')}"`;
const PRIVILEGED = "('doctor', 'super_admin', 'system')";

const SQL = [
  `CREATE OR REPLACE FUNCTION ${S}.sr_role() RETURNS text LANGUAGE sql STABLE AS
     $$ SELECT coalesce(nullif(current_setting('stockroom.role', true), ''), 'none') $$`,

  // Doctor / super admin: anything. Reception: non-surgical, pay-in-full plans only (they create
  // them from the doctor's paper prescription). Surgical plans and all dues: doctor only.
  `CREATE OR REPLACE FUNCTION ${S}.sr_guard_plan() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF ${S}.sr_role() IN ${PRIVILEGED} THEN RETURN NEW; END IF;
     IF ${S}.sr_role() = 'receptionist' AND NEW.type = 'non_surgical' AND NEW.pricing = 'non_package'
        AND NEW."packageAmount" IS NULL AND coalesce(NEW.waived, 0) = 0 AND NEW."dueDate" IS NULL
        AND (TG_OP = 'INSERT' OR (OLD.type = 'non_surgical' AND OLD.pricing = 'non_package')) THEN
       RETURN NEW;
     END IF;
     IF TG_OP = 'INSERT' THEN
       RAISE EXCEPTION 'Only a doctor can create a surgical plan or a due' USING ERRCODE = '42501';
     END IF;
     IF NEW.type IS DISTINCT FROM OLD.type OR NEW.pricing IS DISTINCT FROM OLD.pricing
        OR NEW."packageAmount" IS DISTINCT FROM OLD."packageAmount" OR NEW.discount IS DISTINCT FROM OLD.discount
        OR NEW.waived IS DISTINCT FROM OLD.waived OR NEW."dueDate" IS DISTINCT FROM OLD."dueDate"
        OR NEW.details IS DISTINCT FROM OLD.details OR NEW."DoctorId" IS DISTINCT FROM OLD."DoctorId"
        OR NEW.notes IS DISTINCT FROM OLD.notes THEN
       RAISE EXCEPTION 'Only a doctor can change a surgical plan, its amounts or dues' USING ERRCODE = '42501';
     END IF;
     RETURN NEW;
   END $$`,

  `CREATE OR REPLACE FUNCTION ${S}.sr_plan_open(plan_id integer) RETURNS boolean LANGUAGE sql STABLE AS
     $$ SELECT EXISTS (SELECT 1 FROM ${S}."TreatmentPlans" WHERE id = plan_id AND type = 'non_surgical' AND pricing = 'non_package') $$`,

  `CREATE OR REPLACE FUNCTION ${S}.sr_guard_item() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE plan_id integer;
   BEGIN
     IF ${S}.sr_role() IN ${PRIVILEGED} THEN RETURN coalesce(NEW, OLD); END IF;
     plan_id := CASE WHEN TG_OP = 'DELETE' THEN OLD."TreatmentPlanId" ELSE NEW."TreatmentPlanId" END;
     IF ${S}.sr_role() = 'receptionist' AND ${S}.sr_plan_open(plan_id) THEN
       RETURN coalesce(NEW, OLD);
     END IF;
     IF TG_OP <> 'UPDATE' THEN
       RAISE EXCEPTION 'Only a doctor can add or remove items on a surgical plan' USING ERRCODE = '42501';
     END IF;
     IF NEW.price IS DISTINCT FROM OLD.price OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.name IS DISTINCT FROM OLD.name
        OR NEW.qty IS DISTINCT FROM OLD.qty OR NEW.sessions IS DISTINCT FROM OLD.sessions THEN
       RAISE EXCEPTION 'Only a doctor can change surgical plan items or prices' USING ERRCODE = '42501';
     END IF;
     RETURN NEW;
   END $$`,

  // Payments are a ledger: never edited or deleted (merging duplicates may only re-point PatientId).
  // Surgical payments are recorded by the doctor only.
  `CREATE OR REPLACE FUNCTION ${S}.sr_guard_payment() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF TG_OP = 'INSERT' THEN
       IF ${S}.sr_role() NOT IN ${PRIVILEGED} AND EXISTS (SELECT 1 FROM ${S}."TreatmentPlans" WHERE id = NEW."TreatmentPlanId" AND type = 'surgical') THEN
         RAISE EXCEPTION 'Only a doctor can record a surgical payment' USING ERRCODE = '42501';
       END IF;
       RETURN NEW;
     END IF;
     IF TG_OP = 'DELETE' AND ${S}.sr_role() <> 'system' THEN
       RAISE EXCEPTION 'Payments cannot be deleted' USING ERRCODE = '42501';
     END IF;
     IF TG_OP = 'UPDATE' AND (NEW.amount IS DISTINCT FROM OLD.amount OR NEW.mode IS DISTINCT FROM OLD.mode
        OR NEW."TreatmentPlanId" IS DISTINCT FROM OLD."TreatmentPlanId") AND ${S}.sr_role() <> 'system' THEN
       RAISE EXCEPTION 'Payments cannot be edited' USING ERRCODE = '42501';
     END IF;
     RETURN coalesce(NEW, OLD);
   END $$`,

  `DROP TRIGGER IF EXISTS sr_guard ON ${S}."TreatmentPlans"`,
  `CREATE TRIGGER sr_guard BEFORE INSERT OR UPDATE ON ${S}."TreatmentPlans" FOR EACH ROW EXECUTE FUNCTION ${S}.sr_guard_plan()`,
  `DROP TRIGGER IF EXISTS sr_guard ON ${S}."PlanItems"`,
  `CREATE TRIGGER sr_guard BEFORE INSERT OR UPDATE OR DELETE ON ${S}."PlanItems" FOR EACH ROW EXECUTE FUNCTION ${S}.sr_guard_item()`,
  `DROP TRIGGER IF EXISTS sr_guard ON ${S}."Payments"`,
  `CREATE TRIGGER sr_guard BEFORE INSERT OR UPDATE OR DELETE ON ${S}."Payments" FOR EACH ROW EXECUTE FUNCTION ${S}.sr_guard_payment()`,
];

async function installGuards() {
  for (const q of SQL) await sequelize.query(q);
}

// Runs fn(t) in a transaction where the database knows the acting role.
function asRole(role, fn) {
  return sequelize.transaction(async (t) => {
    await sequelize.query("SELECT set_config('stockroom.role', :role, true)", { replacements: { role }, transaction: t });
    return fn(t);
  });
}

module.exports = { installGuards, asRole };
