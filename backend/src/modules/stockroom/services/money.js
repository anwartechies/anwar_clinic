// Money rules for treatment plans, shared by the API and the dashboard.
//
//  package      One amount set by the doctor (hair transplant is always a package).
//               due = package − paid − waived. Only packages carry a due and due reminders.
//  non_package  Pay in full per visit/service. Never carries a due; `balance` is what is still
//               unbilled/unpaid on the plan, shown to reception as "to collect".
//
// Privacy: surgical (hair-transplant) plans are visible only to doctors and the super admin:
// price, discount, payments, due and clinical details. Others see that a surgical plan exists,
// its medicines and its follow-up date. Package payable = package amount − discount.
const AMOUNT_VIEWERS = ['doctor', 'super_admin'];
const num = (v) => Math.round(Number(v || 0) * 100) / 100;

function totals(plan) {
  const subtotal = num((plan.items || []).reduce((s, i) => s + Number(i.price || 0), 0));
  const paid = num((plan.payments || []).reduce((s, p) => s + Number(p.amount), 0));
  const isPackage = plan.pricing === 'package';
  const payable = num(Math.max(0, (isPackage ? Number(plan.packageAmount || 0) : subtotal) - Number(plan.discount || 0)));
  const waived = isPackage ? num(plan.waived) : 0;
  return {
    pricing: plan.pricing,
    subtotal,
    discount: num(plan.discount),
    packageAmount: isPackage ? num(plan.packageAmount) : null,
    payable,
    paid,
    waived,
    due: isPackage ? num(Math.max(0, payable - paid - waived)) : 0,
    balance: num(Math.max(0, payable - paid - waived)),
    dueDate: plan.dueDate || null,
    remindOn: plan.remindOn || null,
  };
}

const canSeeAmounts = (user, plan) => plan.type !== 'surgical' || AMOUNT_VIEWERS.includes(user.role);

// Plan JSON as this user may see it.
function view(plan, user) {
  const json = typeof plan.toJSON === 'function' ? plan.toJSON() : { ...plan };
  const t = totals(plan);
  if (canSeeAmounts(user, plan)) return { ...json, totals: t, amountsHidden: false };
  // Surgical plans are private to the doctor: no amounts, no due, no clinical details.
  // Reception keeps the medicine lines (to hand them over) and the follow-up date.
  delete json.packageAmount; delete json.discount; delete json.waived; delete json.payments;
  delete json.dueDate; delete json.remindOn; delete json.notes;
  json.details = {};
  json.items = (json.items || []).filter((i) => i.kind === 'medicine').map(({ price, ...rest }) => rest);
  return { ...json, totals: { pricing: t.pricing }, amountsHidden: true };
}

module.exports = { totals, view, canSeeAmounts, AMOUNT_VIEWERS, num };
