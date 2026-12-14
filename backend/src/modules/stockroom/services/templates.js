// Default treatment-plan templates. The doctor starts from one, then unticks / edits / prices items.
// Items with `on: false` are offered but not pre-selected. Medicine names are matched to stock by name.
const COMMON = {
  grades: {
    male: ['Norwood I', 'Norwood II', 'Norwood IIa', 'Norwood III', 'Norwood III vertex', 'Norwood IV', 'Norwood V', 'Norwood VI', 'Norwood VII'],
    female: ['Ludwig I', 'Ludwig II', 'Ludwig III'],
  },
  diagnoses: [
    'Androgenetic alopecia', 'Female pattern hair loss', 'Telogen effluvium', 'Alopecia areata',
    'Traction alopecia', 'Diffuse thinning', 'Dandruff / seborrhoeic dermatitis', 'Beard / eyebrow hypotrichosis',
  ],
};

const NON_SURGICAL = {
  type: 'non_surgical',
  label: 'Non-surgical',
  items: [
    { kind: 'procedure', name: 'PRP', sessions: 6, gapDays: 30, on: true },
    { kind: 'procedure', name: 'GFC', sessions: 4, gapDays: 30, on: false },
    { kind: 'procedure', name: 'Exosomes', sessions: 3, gapDays: 30, on: false },
    { kind: 'procedure', name: 'Mesotherapy', sessions: 6, gapDays: 15, on: false },
    { kind: 'procedure', name: 'LLLT (laser)', sessions: 12, gapDays: 7, on: false },
    { kind: 'medicine', name: 'Minoxidil 5% solution', qty: 1, dose: '1 ml on scalp', frequency: 'Twice daily', duration: '6 months', on: true },
    { kind: 'medicine', name: 'Finasteride 1 mg', qty: 3, dose: '1 tablet', frequency: 'Once daily', duration: '3 months', on: true },
    { kind: 'medicine', name: 'Biotin 10 mg', qty: 3, dose: '1 tablet', frequency: 'Once daily', duration: '3 months', on: true },
    { kind: 'medicine', name: 'Multivitamin', qty: 3, dose: '1 tablet', frequency: 'Once daily after food', duration: '3 months', on: false },
    { kind: 'medicine', name: 'Ketoconazole 2% shampoo', qty: 1, dose: 'Leave 5 min, rinse', frequency: 'Twice a week', duration: '2 months', on: false },
  ],
  followUps: ['1 month', '3 months', '6 months'],
};

const SURGICAL = {
  type: 'surgical',
  label: 'Surgical (hair transplant)',
  techniques: ['FUE', 'FUT', 'DHI', 'Beard transplant', 'Eyebrow transplant'],
  recipientZones: ['Hairline', 'Frontal', 'Mid-scalp', 'Crown', 'Temples', 'Beard', 'Eyebrows'],
  donorAreas: ['Occipital (back)', 'Parietal (sides)', 'Beard', 'Chest / body'],
  preOpTests: ['CBC', 'BT / CT', 'Blood sugar (RBS)', 'HIV', 'HBsAg', 'HCV'],
  preOpInstructions: [
    'Stop smoking and alcohol 1 week before surgery',
    'Stop blood thinners only on doctor advice',
    'Stop minoxidil 3 days before surgery',
    'Wash hair with normal shampoo on the morning of surgery',
    'Have a light breakfast; wear a front-button shirt',
  ],
  items: [
    { kind: 'procedure', name: 'Hair transplant surgery', sessions: 1, on: true },
    { kind: 'test', name: 'Pre-op blood tests', sessions: 1, on: true },
    { kind: 'medicine', name: 'Antibiotic (post-op)', qty: 1, dose: '1 tablet', frequency: 'Twice daily', duration: '5 days', on: true },
    { kind: 'medicine', name: 'Painkiller (post-op)', qty: 1, dose: '1 tablet', frequency: 'When needed', duration: '3 days', on: true },
    { kind: 'medicine', name: 'Anti-swelling steroid', qty: 1, dose: 'As prescribed', frequency: 'Once daily', duration: '3 days', on: true },
    { kind: 'medicine', name: 'Antiseptic scalp lotion', qty: 1, dose: 'Spray on grafts', frequency: 'Every 2 hours', duration: '5 days', on: true },
    { kind: 'procedure', name: 'PRP', sessions: 3, gapDays: 30, note: 'Post-op, from 1 month', on: true },
    { kind: 'medicine', name: 'Minoxidil 5% solution', qty: 1, dose: '1 ml on scalp', frequency: 'Twice daily', duration: 'From 1 month, 6 months', on: false },
  ],
  followUps: ['Day 1 (dressing)', 'Day 10 (first wash)', '1 month', '3 months', '6 months', '12 months'],
};

module.exports = { COMMON, NON_SURGICAL, SURGICAL, all: () => ({ common: COMMON, templates: [NON_SURGICAL, SURGICAL] }) };
