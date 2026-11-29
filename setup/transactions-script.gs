// نظام متابعة المعاملات – مخزن البيانات (Google Apps Script، يعمل داخل حساب Google الخاص بك)
// Transactions tracker – data store. Paste into a NEW project at script.google.com
// (keep it separate from the Ward Library results project).
// Change the two PINs below, then deploy as a Web app (see setup/HOW-TO-TRANSACTIONS.md).

const STAFF_PIN = "1111";   // رمز الموظفين: عرض المعاملات وتسجيل الإجراءات
const ADMIN_PIN = "9999";   // رمز المسؤول: حذف المعاملات وتعديل الأقسام (ويعمل كرمز موظف أيضاً)

const DEFAULT_DEPTS = ["قسم الاقتصاد", "القسم الإلكتروني", "قسم الأمن السيبراني", "قسم المالية"];
const TX_TAB = "المعاملات";
const TX_HEAD = ["المعرّف", "رقم المعاملة", "الموضوع", "مقدّم الطلب", "الجهة الحالية", "الحالة", "آخر تحديث", "البيانات (لا تعدّل)"];
const DEPT_TAB = "الأقسام";
const MAX_TEXT = 2000;

function book_() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("SHEET_ID");
  if (id) return SpreadsheetApp.openById(id);
  const ss = SpreadsheetApp.create("نظام متابعة المعاملات");
  props.setProperty("SHEET_ID", ss.getId());
  return ss;
}
function tab_(name, head) {
  const ss = book_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (head) { sh.appendRow(head); sh.setFrozenRows(1); }
    if (name === DEPT_TAB) DEFAULT_DEPTS.forEach(d => sh.appendRow([d]));
  }
  return sh;
}
const txTab_ = () => tab_(TX_TAB, TX_HEAD);
const deptTab_ = () => tab_(DEPT_TAB, ["القسم (بالترتيب)"]);

// text that cannot start a spreadsheet formula, and is never longer than MAX_TEXT
const clean_ = (v, max) => String(v == null ? "" : v).replace(/^[=+\-@]+/, "").slice(0, max || MAX_TEXT);
const STATUS_AR = { open: "قيد المتابعة", done: "منجزة" };

function depts_() {
  const sh = deptTab_();
  const n = sh.getLastRow();
  if (n < 2) return DEFAULT_DEPTS.slice();
  return sh.getRange(2, 1, n - 1, 1).getValues().map(r => String(r[0]).trim()).filter(Boolean);
}
function rows_() {
  const sh = txTab_();
  const n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, TX_HEAD.length).getValues();
}
function all_() {
  return rows_().map(r => { try { const t = JSON.parse(r[7]); t.id = String(r[0]); return t; } catch (e) { return null; } }).filter(Boolean);
}
function findRow_(id) {
  const ids = rows_().map(r => String(r[0]));
  const i = ids.indexOf(String(id));
  return i < 0 ? -1 : i + 2;
}
function writeRow_(rowNo, t) {
  const row = [t.id, clean_(t.ref, 60), clean_(t.subject, 300), clean_(t.applicant, 200), clean_(t.holder, 200),
    STATUS_AR[t.status] || t.status, new Date(t.updatedAt || Date.now()), JSON.stringify(t)];
  const sh = txTab_();
  if (rowNo < 0) sh.appendRow(row); else sh.getRange(rowNo, 1, 1, row.length).setValues([row]);
}
function entry_(e) {
  const ACTS = ["create", "forward", "sign", "back", "note", "done", "reopen"];
  return {
    at: Date.now(),
    action: ACTS.indexOf(e.action) >= 0 ? e.action : "note",
    from: clean_(e.from, 200), to: clean_(e.to, 200), by: clean_(e.by, 200),
    note: clean_(e.note), recordedBy: clean_(e.recordedBy, 100), uid: clean_(e.uid, 40)
  };
}

function handle_(req) {
  const pin = String(req.pin || "");
  const isAdmin = pin === ADMIN_PIN || String(req.adminPin || "") === ADMIN_PIN;
  if (pin !== STAFF_PIN && pin !== ADMIN_PIN) return { ok: false, error: "pin" };
  const a = req.action;
  if (a === "list") return { ok: true, txns: all_(), depts: depts_(), now: Date.now() };
  if (a === "checkAdmin") return { ok: isAdmin, error: isAdmin ? "" : "admin" };

  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    if (a === "create") {
      const d = req.data || {}, now = Date.now();
      // the page sends its own id, so a retried request never creates the transaction twice
      const id = /^[a-z0-9]{8,40}$/.test(String(d.id || "")) ? String(d.id) : Utilities.getUuid().replace(/-/g, "").slice(0, 16);
      if (findRow_(id) > 0) return { ok: true, id: id };
      const t = {
        id: id,
        ref: clean_(d.ref, 60), subject: clean_(d.subject, 300), summary: clean_(d.summary),
        applicant: clean_(d.applicant, 200), type: clean_(d.type, 100),
        priority: d.priority === "high" ? "high" : "normal",
        holder: clean_(d.holder, 200), status: "open", createdAt: now, updatedAt: now,
        createdBy: clean_(d.createdBy, 100),
        history: [entry_(Object.assign({}, (d.history || [])[0] || {}, { action: "create" }))]
      };
      if (!t.subject || !t.holder) return { ok: false, error: "missing" };
      writeRow_(-1, t);
      return { ok: true, id: t.id };
    }
    if (a === "addEntry" || a === "update") {
      const rowNo = findRow_(req.id);
      if (rowNo < 0) return { ok: false, error: "not_found" };
      const t = JSON.parse(txTab_().getRange(rowNo, 8).getValue());
      t.id = String(req.id);
      if (a === "addEntry") {
        const e = entry_(req.entry || {});
        if (e.uid && (t.history || []).some(x => x.uid === e.uid)) return { ok: true };   // already saved (retried request)
        t.history = (t.history || []).concat([e]);
        const p = req.patch || {};
        if (p.holder != null) t.holder = clean_(p.holder, 200);
        if (p.status === "done" || p.status === "open") t.status = p.status;
      } else {
        const f = req.fields || {};
        ["summary", "subject", "applicant", "type", "ref"].forEach(k => { if (f[k] != null) t[k] = clean_(f[k], k === "summary" ? MAX_TEXT : 300); });
        if (f.priority) t.priority = f.priority === "high" ? "high" : "normal";
      }
      t.updatedAt = Date.now();
      writeRow_(rowNo, t);
      return { ok: true };
    }
    if (a === "delete") {
      if (!isAdmin) return { ok: false, error: "admin" };
      const rowNo = findRow_(req.id);
      if (rowNo > 0) txTab_().deleteRow(rowNo);
      return { ok: true };
    }
    if (a === "setDepts") {
      if (!isAdmin) return { ok: false, error: "admin" };
      const list = (req.list || []).map(x => clean_(x, 100).trim()).filter(Boolean).slice(0, 12);
      if (!list.length) return { ok: false, error: "missing" };
      const sh = deptTab_();
      if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 1).clearContent();
      sh.getRange(2, 1, list.length, 1).setValues(list.map(x => [x]));
      return { ok: true, depts: list };
    }
    return { ok: false, error: "action" };
  } finally { lock.releaseLock(); }
}

const json_ = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: "bad_request" }); }
  return json_(handle_(req));
}

// GET is the fallback for browsers that block the cross-site POST: ?payload=<json>&callback=<fn>
function doGet(e) {
  const p = e.parameter || {};
  const cb = /^[A-Za-z_$][\w$]{0,40}$/.test(p.callback || "") ? p.callback : "";
  let res;
  if (!p.payload) res = { ok: true, app: "transactions" };
  else { try { res = handle_(JSON.parse(p.payload)); } catch (err) { res = { ok: false, error: "bad_request" }; } }
  if (cb) return ContentService.createTextOutput(cb + "(" + JSON.stringify(res) + ")").setMimeType(ContentService.MimeType.JAVASCRIPT);
  return json_(res);
}
