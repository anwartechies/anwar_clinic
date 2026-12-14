# NextGen 360: clinic flow, UX and permissions spec

This spec covers the receptionist, doctor, manager, staff and super admin apps (one mobile app, role-based). The API is the `stockroom` module at `/api/stockroom`, and the data lives in the `stockroom` Postgres schema.

## 1. Roles

| Role | App home | Bottom bar |
|---|---|---|
| Receptionist | Queue | Queue · Patients · Medicines · Dues & calls · Dashboard |
| Doctor | Queue | Queue · Patients · Tasks · Dashboard |
| Manager | Dashboard | Dashboard · Tasks · Stock · Add · Alerts |
| Staff (employee) | Home | Home · My tasks · Pick · History |
| Super admin | Today | Today · Clinic · Queue · Stock · Team |

## 2. Screens

### 2.1 Quick registration (Receptionist, Doctor, Manager; also Staff via Pick)
- **Required:** name, age and a 10-digit mobile number. Gender, address, concern, medical conditions and "referred by" sit behind **+ More details**, and can also be filled in later from *Edit patient*.
- **On save:** the server generates the patient ID. Reception, doctor and manager registrations are also added to **today's queue** automatically. A *VIP* tick gives a VIP token. Staff quick-add from Pick does not queue the patient.
- **Success screen:** the patient card shows the name, the ID, a QR code of the ID, age and ••••last 4 digits, plus the token number. Actions: *Back to queue* and *Open patient / add details*.
- **Duplicate warning:** if the mobile number matches an existing record and the name is similar (same name, one contains the other, same first name, or at most 2 typos), a sheet lists the matches. Staff either open the existing patient or tap *No, it's a different person — register*. A different name on the same mobile (for example a family member) is not flagged.

### 2.2 Patient ID
- **Format:** `NG-<BRANCH>-<YYMM>-<SEQ>-<CHECK>`, for example `NG-PAT01-2612-0042-2`.
  - `NG`: clinic prefix (`STOCKROOM_PATIENT_ID_PREFIX`, set per clinic for SaaS).
  - `PAT01`: branch code (`STOCKROOM_BRANCH_CODE`).
  - `2612`: year and month of the first visit, in IST.
  - `0042`: running number for that branch and month.
  - `2`: Luhn check digit over `YYMM+SEQ`.
  - Note: the example in the request, `…-2612-0042-7`, does not pass Luhn. The correct check digit for `2612`+`0042` is `2`.
- **Generation:** reception never types the ID. It never changes when the name or phone is edited, and it is never reused, including after a merge.
- **Existing patients** were given IDs from the month they were registered, oldest first. Their old `PT-xxxx` code still works in search.
- **Where it shows:** queue, patient list and search, patient card (with QR), prescription pad header, plan view, payments, dues and due calls, call notes, staff tasks, Pick, and pickup history and reports.
- **Search** (one box) accepts any of:
  - The full ID: an exact match. An ID with a wrong check digit is **rejected** with "not a valid patient ID", so a typo never opens someone else's record.
  - Digits: a mobile number match.
  - Text: name, ID or old code.

  Every result shows the ID, age and ••••last 4 digits of the mobile, so staff can pick between patients with the same name.

### 2.3 Merge duplicates (Doctor, Manager, Super admin)
- The patient record lists **Possible duplicates** (same mobile, similar name).
- *Merge* opens a sheet showing which record is kept: always the **older** one, whose ID is kept.
- Visits, plans, payments, pickups and call notes move to the kept record. Blank fields on the kept record are filled from the other record. The other record is marked merged and its ID retired.
- Each merge is written to the **audit log** (`patient.merge`).

### 2.4 Prescription pad: "Treatment plan" section (Doctor)
- The doctor chooses **Surgical** (hair transplant) or **Non-surgical**, then fills in diagnosis, items and follow-ups as before.
- **Surgical (hair transplant):** always a **Package**.
  - The doctor enters the **package amount** (the total the patient pays) and a **due reminder date**.
- **Non-surgical:** the doctor chooses **Package** or **Non-package**.
  - **Package:** same as surgical, with a package amount and a due reminder date.
  - **Non-package:** the patient pays each visit or service in full, using the item prices. There is no due, no write-off and no reminder.
- A package plan cannot be submitted without an amount.
- Only the doctor (or super admin) can set or change the pricing type, package amount, item prices, discount, write-off (waived) and due date. From a plan the doctor uses *Package amount & due*; every change is audit-logged (`plan.billing`).

### 2.5 Payments at reception
- On a plan, *Record payment* asks for **amount received** and mode (cash, UPI, card, other).
  - **Package:** any amount up to the due. Whatever is unpaid stays as **Due**.
  - **Non-package:** the "to collect" amount is pre-filled. It can never exceed what is left, and no due is ever created.
- Reception cannot edit or delete payments. Reception cannot create or change a due. The screen says "Only the doctor can change the due amount."

### 2.6 Medicine dispensing (Receptionist)
- **Medicines** tab: every prescribed medicine not yet given, with the patient ID.
- *Give medicine*: confirm the stock item and the quantity, then tap **Medicine given**. Only then is that quantity deducted from inventory, from the batch that expires first (FEFO), and recorded as a pickup.
- Nothing is deducted for medicines that are not marked given.
- The *Given* tab shows the history.

### 2.7 Hair-transplant privacy and due follow-up
- For **surgical** plans, the package amount, item prices, discount, write-off and payment history are visible only to the **doctor and super admin**.
  - Everyone else (receptionist, manager) sees *Plan: Package*, the **due amount** and the **due reminder date**, with the note "Treatment amount is visible to the doctor only".
  - Hair-transplant amounts are also left out of "billed" on their dashboard.
- **Dues & calls** (Receptionist): **Due calls today** lists package plans with money due whose reminder date is today or earlier (overdue reminders stay on the list).
  - Each entry shows the name, ID, age, ••••last 4, due amount, reminder date and the last call note.
  - Actions: *Call* (dials the patient) and *Add call note*: what the patient said (quick chips plus free text), and optionally **Call again on**, which moves the reminder (snooze). The doctor sets the original due date.
- **Call notes** appear on the patient record for the doctor (and the front desk), newest first.

## 3. Permissions matrix

| Action | Super admin | Doctor | Receptionist | Manager | Staff |
|---|:-:|:-:|:-:|:-:|:-:|
| Register patient (+ auto queue) | ✓ (queue) | ✓ (queue) | ✓ (queue) | ✓ (queue) | ✓ (no queue) |
| Edit patient details (ID immutable) | ✓ | ✓ | ✓ | ✓ | – |
| Merge duplicate patients | ✓ | ✓ | – | ✓ | – |
| Queue: view / add / no-show | ✓ | ✓ | ✓ | ✓ | – |
| Call patient in (next / direct VIP) | ✓ | ✓ | – | – | – |
| Create / edit treatment plan, pricing, package amount | ✓ | ✓ | – | – | – |
| Create / edit due (package amount, waived, due date, item prices) | ✓ | ✓ | – | – | – |
| Snooze due reminder via call note | ✓ | ✓ | ✓ | ✓ | – |
| See hair-transplant amounts | ✓ | ✓ | due only | due only | – |
| Record payment | ✓ | ✓ | ✓ | ✓ | – |
| Edit / delete payment | – | – | – | – | – |
| Dispense prescribed medicine | ✓ | ✓ | ✓ (medicines only) | ✓ | assigned only |
| Do procedure session | ✓ | ✓ | – | ✓ | assigned only |
| Assign tasks | ✓ | ✓ | – | ✓ | – |
| Due calls list, call notes | ✓ | ✓ | ✓ | ✓ | – |

## 4. Database rules (enforced in Postgres, not only in the API)
- **Acting role:** every API write that touches plans runs in a transaction that tells the database who is acting (`set_config('stockroom.role', <role>, true)`). Triggers then enforce the following, raising SQLSTATE `42501`, which the API returns as **403**:
  - **TreatmentPlans:** only `doctor`, `super_admin` or `system` (migrations) may insert a plan, or change `type`, `pricing`, `packageAmount`, `discount`, `waived`, `dueDate`, `details` or `DoctorId`. Other roles may change only `status`, `remindOn` (snooze) and `PatientId` (merge).
  - **PlanItems:** only those roles may insert or delete items, or change `price`, `kind`, `name`, `qty` or `sessions`. Others may update only progress fields (done, status, assignee).
  - **Payments:** an append-only ledger. Amount, mode and plan can never be changed, and rows can't be deleted, except by `system`. `PatientId` may change, for merges.
  - A write with **no role set at all** (a hand-written query, a bug) is treated as `none` and is rejected.
- **Why triggers, not RLS:** the app connects as a single database user and the "who" is the app user's role, so the role travels per transaction and triggers check it per column. Row-level security would only filter rows, not the money columns.
- **Patient ID uniqueness:** a unique index `Patients_uid_unique`.
  - One deployment is one clinic (org), so the index is per org. A future multi-org table would make it `(orgId, uid)`.
  - Sequence numbers come from `IdSequences` (one row per prefix-branch-month) via a single `INSERT … ON CONFLICT DO UPDATE SET last = last + 1 RETURNING last`. The row lock serialises concurrent registrations, so no two patients get the same number, and a number is never handed out twice.
- **Audit log** (`AuditLogs`): patient merges and every doctor billing change, with before and after values and the user.

## 5. Business rules summary
- Hair transplant is always a package. Non-surgical is package or non-package.
- Only packages carry a due, a write-off or reminders. Non-package plans are paid in full per visit.
- Due = package amount − paid − waived. The doctor sets the due date. Reception may push the next reminder later, but never earlier than today.
- Medicines are deducted from stock only when marked given.

## 6. Tests
`cd backend && STOCKROOM_DB_PASSWORD=… npm run test:stockroom` (`node:test`, local Postgres) creates the throwaway schema `sr_roles_test` and checks:
- **Quick registration:** required fields, auto-queue, and that the ID can't be edited.
- **Patient ID:** IDs stay unique under 12 concurrent registrations, the unique index rejects a duplicate set by hand, and a bad check digit is rejected.
- **Search and duplicates:** search by ID, phone, name and legacy code; the duplicate warning and family-member exception; merge refused for reception and staff, allowed for the manager, keeps the older ID and writes the audit log.
- **Treatment plans:** only the doctor may create a plan; surgical must be a package; a package needs an amount; non-package never has a due.
- **Dues in the API:** reception, manager and staff get 403 on billing and plan edits.
- **Dues in the database:** roles `none`, receptionist, manager and employee are rejected by the triggers on amounts, due date and item prices, and payments can't be deleted. Snoozing `remindOn` is allowed.
- **Payments:** package payments capped at the due, non-package paid in full, and staff blocked.
- **Privacy:** hair-transplant redaction for reception and manager in the plan, the patient record and dues, while doctor and admin see everything.
- **Due calls and notes:** the due-calls list excludes non-package plans; call notes snooze the reminder; the doctor sees the notes.
- **Dispensing:** reception dispenses medicines only, and stock drops by exactly the quantity given.
