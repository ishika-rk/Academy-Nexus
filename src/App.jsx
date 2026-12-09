import { useState, useEffect, useRef, Fragment } from "react";
import { db, auth, storage } from "./firebase";
import { collection, doc, addDoc, setDoc, updateDoc, deleteDoc, onSnapshot, getDoc, query, orderBy, writeBatch, deleteField } from "firebase/firestore";
import { onAuthStateChanged, signOut, sendPasswordResetEmail, createUserWithEmailAndPassword, signInWithEmailAndPassword, updateProfile } from "firebase/auth";
import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from "firebase/storage";

// ─── Seed Data ────────────────────────────────────────────────────────────────

const EXAM_TITLE_PRESETS = ["Placement Online Assessment", "Preliminary Online Assessment", "Offline Placement Exam"];
const TIME_SLOTS = ["9:00 AM – 11:00 AM", "11:00 AM – 1:00 PM", "2:00 PM – 4:00 PM", "4:00 PM – 6:00 PM"];
const BUCKETS = ["New Students Only", "Old Students Only", "Old + New (Mixed)"];
const SECTIONS = ["Aptitude", "Technical", "Domain"];
// For Config Library type filter
const EXAM_TYPES = ["Placement Online Assessment", "Preliminary Online Assessment", "DSA Assessment", "Offline Placement Exam", "Technical Assessment", "Aptitude Test", "Domain Assessment"];
// Any exam.type in this list gets Offline treatment app-wide: multi-location chips,
// per-student Location column in the CSV, the embedded Drive Expenses widget on Exam
// Details, and inclusion in the Drive Expenses page/tabs. NOT the same as "uses a Cycle
// number" or "uses Week/Batch" — those are separate opt-in lists below, since Competency
// Offline needs Locations but has no Cycle and isn't scheduled by Week/Batch (goes by
// Drive Date instead).
const OFFLINE_EXAM_TYPES = ["Offline Placement Exam", "Competency Offline"];
// Only these exam types show/require a Cycle number (Add/Edit Exam modal, completeness
// check, "C{n}" badge). Competency Offline deliberately excluded — see above.
const CYCLE_EXAM_TYPES = ["Offline Placement Exam"];
// Exam types in this list skip Week/Batch calculation entirely (no W{n}/B{n} badges, no
// week/batch-based Mock/Main tags) — identified by Drive Date instead. Everything NOT in
// this list keeps the existing Week/Batch behavior, including other custom categories.
const NO_BATCH_WEEK_TYPES = ["Competency Offline", "Competency Online"];
const usesBatchWeek = (type) => !NO_BATCH_WEEK_TYPES.includes(type);
// Exam types that take a POC-entered Domain instead of a Week/Batch identifier — the
// Exam Details table swaps its first two columns (Exam → Domain, W/B → Date) for these.
const COMPETENCY_EXAM_TYPES = ["Competency Offline", "Competency Online"];
// Starting Domain list for the Competency tabs, used until that tab's list is edited via Manage
// Domains. Every other tab starts empty.
const DEFAULT_COMPETENCY_DOMAINS = ["Problem Solving with DSA", "Frontend Engineering", "Software Engineering Fundamentals", "Backend Development", "Gen AI"];
// Each Exam Details tab keeps its own Domain list. They all live in the settings/competencyDomains
// doc (named before lists went per-tab) as byTab[tabId]; its older top-level `domains` field was
// the single shared Competency list and still seeds the Competency tabs until they're edited.
const domainsForTab = (domainLists, tab) =>
  domainLists.byTab?.[tab] || (COMPETENCY_EXAM_TYPES.includes(tab) ? (domainLists.domains || DEFAULT_COMPETENCY_DOMAINS) : []);
// Exam types with no defined Mock/Main tag convention yet — genTags returns "—" for both
// rather than guessing a format. Add a real format to genTags (and drop the type from this
// list) once one is actually defined.
const NO_TAG_TYPES = ["Competency Assessments"];
const getExamProgramHead = (e) => {
  const prog = e.program || "core-assessments";
  if (prog === "online" || prog === "offline") return prog;
  return OFFLINE_EXAM_TYPES.includes(e.type) ? "offline" : "online";
};

// Fixed presets map to the Online/Offline heads; any other exam category (custom, typed by
// the user in the Add Exam modal) becomes its own head so the Exam Details page can give it
// its own tab. Other pages still use getExamProgramHead above and bucket those under "Online".
const FIXED_CATEGORY_PROGRAM = {
  "Placement Online Assessment": "online",
  "Preliminary Online Assessment": "online",
  "Offline Placement Exam": "offline",
};
function deriveProgramForType(type) {
  if (!type) return "online";
  return FIXED_CATEGORY_PROGRAM[type] || type;
}
const getExamCategoryHead = (e) => {
  const prog = e.program;
  if (prog === "online" || prog === "offline") return prog;
  if (prog) return prog;
  return OFFLINE_EXAM_TYPES.includes(e.type) ? "offline" : "online";
};

// ─── Roles & Permissions ──────────────────────────────────────────────────────
const PERMISSIONS = {
  super_admin: ["*"],
  admin:       ["exam.read", "exam.notify", "student.read", "student.count", "configs.write", "configs.assessmentLink", "generate", "results.write", "results.read", "expenses.read", "interviews.read", "interviews.sync", "interviews.delete", "resultsDirectory.read", "resultsDirectory.write"],
  poc:         ["exam.read", "exam.write", "exam.notify", "student.read", "student.write", "student.count", "configs.read", "results.write", "results.read", "expenses.read", "expenses.write", "interviews.read", "resultsDirectory.read"],
  content:     ["exam.read", "student.count", "configs.write", "generate", "results.read", "interviews.read"],
  // Deliberately minimal by default — meant for roles scoped to a single tab (e.g. a POC who
  // only handles post-offline interview coordination). Grant more via the Team & Roles matrix.
  interview_poc: ["interviews.read", "results.read", "results.write", "resultsDirectory.read"],
};
// Actions added after the settings/permissions doc was first seeded in Firestore — the
// live doc only self-seeds from PERMISSIONS once (on first-ever creation), so any action
// introduced later has to be topped up into an already-existing doc explicitly, or roles
// other than super_admin silently never get it even though PERMISSIONS says they should.
// interviews.sync and interviews.delete deliberately NOT listed here — the top-up below applies a
// new action to every role equally, which would hand it to poc/content/interview_poc too. Both are
// meant for Admin/Super Admin only, so instead of auto-granting broadly, each is toggled on for
// Admin once, by hand, in the Team & Roles matrix below. For interviews.delete specifically: on an
// already-seeded settings/permissions doc (any deployment from before this was added), a
// super_admin needs to open Team & Roles and tick it on for Admin once — PERMISSIONS.admin above
// only applies to a brand-new doc's first-ever seed.
const NEW_PERMISSION_ACTIONS = ["expenses.read", "expenses.write", "results.read", "interviews.read"];
let activePermissions = { ...PERMISSIONS };
function can(role, action) {
  const perms = activePermissions[role] || [];
  return perms.includes("*") || perms.includes(action);
}

// Returns the ISO date string (YYYY-MM-DD) of the Monday of the given date's week.
function getMondayOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const day = d.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d.toISOString().slice(0, 10);
}

// Week number = rank of this date's Mon–Sun week among all weeks that have at least one exam.
// Empty calendar weeks are not counted — so no gaps in week numbering.
function getWeek(dateStr, allExams) {
  if (!dateStr || !allExams || allExams.length === 0) return null;
  const targetMonday = getMondayOf(dateStr);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const uniqueMondays = [...new Set(
    allExams
      .filter(e => e.mainStartDate && (!e.cancelled || new Date(e.mainStartDate + "T00:00:00") < today))
      .map(e => getMondayOf(e.mainStartDate))
  )].sort();
  const idx = uniqueMondays.indexOf(targetMonday);
  return idx === -1 ? null : idx + 1;
}

// Determine batch number for a given exam among all exams in the same week & same type
function _slotStartMinutes(slotStr) {
  if (!slotStr) return 0;
  const m = slotStr.match(/^(\d+):(\d+)\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]), min = parseInt(m[2]);
  const ap = m[3].toUpperCase();
  if (ap === "PM" && h !== 12) h += 12;
  if (ap === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

function getBatch(exam, allExams) {
  if (!exam.mainStartDate) return 1;
  const w = getWeek(exam.mainStartDate, allExams);
  const batchToday = new Date(); batchToday.setHours(0, 0, 0, 0);
  const sameWeekSameType = allExams
    .filter(e => e.type === exam.type && e.mainStartDate && (!e.cancelled || new Date(e.mainStartDate + "T00:00:00") < batchToday) && getWeek(e.mainStartDate, allExams) === w)
    .sort((a, b) => {
      const dateDiff = new Date(a.mainStartDate) - new Date(b.mainStartDate);
      if (dateDiff !== 0) return dateDiff;
      return _slotStartMinutes(a.mainSlot) - _slotStartMinutes(b.mainSlot);
    });
  const idx = sameWeekSameType.findIndex(e => e.id === exam.id);
  return idx + 1;
}

// Check which required fields are missing — drives the "incomplete" indicator on cards
function getCompletenessInfo(exam) {
  const missing = [];
  if (!exam.mainTitle)     missing.push("Main title");
  if (!exam.mainStartDate) missing.push("Main start date");
  if (!exam.mainEndDate)   missing.push("Main end date");
  if (!exam.mainSlot)      missing.push("Main time slot");
  if (exam.requireMock !== false) {
    if (!exam.mockTitle)     missing.push("Mock title");
    if (!exam.mockStartDate) missing.push("Mock start date");
    if (!exam.mockEndDate)   missing.push("Mock end date");
    if (!exam.mockSlot)      missing.push("Mock time slot");
  }
  if (CYCLE_EXAM_TYPES.includes(exam.type) && !exam.cycle) missing.push("Cycle number");
  if (OFFLINE_EXAM_TYPES.includes(exam.type) && !(exam.locations && exam.locations.length)) missing.push("Exam location");
  if (COMPETENCY_EXAM_TYPES.includes(exam.type) && !exam.domain) missing.push("Domain");
  return { isComplete: missing.length === 0, missing };
}

function _parseSlotEnd(slotStr) {
  let h = 23, m = 59;
  if (slotStr) {
    const match = slotStr.match(/[–-]\s*(\d+):(\d+)\s*(AM|PM)/i);
    if (match) {
      h = parseInt(match[1]);
      m = parseInt(match[2]);
      const period = match[3].toUpperCase();
      if (period === "PM" && h !== 12) h += 12;
      if (period === "AM" && h === 12) h = 0;
    }
  }
  return { h, m };
}

function isExamDatePast(exam) {
  if (!exam.mainEndDate) return false;
  const { h, m } = _parseSlotEnd(exam.mainSlot);
  const end = new Date(`${exam.mainEndDate}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
  return new Date() > end;
}

// Past + notified = completed. Past + not notified = flagged (not considered). Future = upcoming. Cancelled = cancelled.
function getExamStatus(exam) {
  if (exam.cancelled) return "cancelled";
  if (!isExamDatePast(exam)) return "upcoming";
  return exam.notifiedOps ? "completed" : "flagged";
}

function getMockStatus(exam) {
  if (!exam.mockEndDate) return "upcoming";
  const { h, m } = _parseSlotEnd(exam.mockSlot);
  const end = new Date(`${exam.mockEndDate}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
  return new Date() > end ? "completed" : "upcoming";
}

function businessDaysUntil(dateStr) {
  if (!dateStr) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(dateStr + "T00:00:00");
  if (target <= today) return 0;
  let count = 0;
  const d = new Date(today);
  while (d < target) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

// Required student CSV columns and how leniently we'll match a header to each.
const STUDENT_COLUMN_CHECKS = [
  ["UID", /^uid$/i],
  ["Name", /^name$/i],
  ["Phone Number", /phone/i],
  ["Email ID", /email/i],
];

// Offline drives can span multiple locations under one exam record/link — Location is
// required per-student there so analytics/expense trackers can be sliced by venue.
const OFFLINE_STUDENT_COLUMN_CHECKS = [
  ["Location", /location|venue/i],
];

function missingStudentColumns(headers, isOffline = false) {
  const checks = isOffline ? [...STUDENT_COLUMN_CHECKS, ...OFFLINE_STUDENT_COLUMN_CHECKS] : STUDENT_COLUMN_CHECKS;
  return checks.filter(([, re]) => !headers.some(h => re.test(h))).map(([label]) => label);
}

function handleUploadFile(examId, file, uploads, onAddUpload, isOffline = false, examLocations = []) {
  if (!file) return Promise.resolve();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      const { headers, rows } = parseCSV(e.target.result);
      const missing = missingStudentColumns(headers, isOffline);
      if (missing.length) {
        resolve({ fileName: file.name, missing });
        return;
      }
      const existingRows = uploads.filter(u => u.examId === examId).flatMap(u => u.rows);
      const emailKey = headers.find(h => /email/i.test(h));
      const uidKey = headers.find(h => /^uid$/i.test(h));
      const seenE = new Set(existingRows.map(r => emailKey && r[emailKey]).filter(Boolean));
      const seenU = new Set(existingRows.map(r => uidKey && r[uidKey]).filter(Boolean));
      const finalRows = rows.map(row => {
        const em = emailKey && row[emailKey];
        const uid = uidKey && row[uidKey];
        const isDup = (em && seenE.has(em)) || (uid && seenU.has(uid));
        if (em) seenE.add(em);
        if (uid) seenU.add(uid);
        return { ...row, _status: isDup ? "duplicate" : "registered" };
      });
      await onAddUpload({ examId, fileName: file.name, uploadedAt: new Date().toISOString().split("T")[0], headers, rows: finalRows });
      const cleanCount = finalRows.filter(r => r._status !== "duplicate").length;
      const dupCount = finalRows.filter(r => r._status === "duplicate").length;
      let unknownLocations, unknownLocationCount;
      if (isOffline && examLocations.length) {
        const locKey = headers.find(h => /location|venue/i.test(h));
        const known = new Set(examLocations.map(l => l.trim().toLowerCase()));
        const badRows = finalRows.filter(r => r._status !== "duplicate" && locKey && r[locKey] && !known.has(r[locKey].trim().toLowerCase()));
        if (badRows.length) {
          unknownLocations = [...new Set(badRows.map(r => r[locKey].trim()))];
          unknownLocationCount = badRows.length;
        }
      }
      resolve({ fileName: file.name, cleanCount, dupCount, unknownLocations, unknownLocationCount });
    };
    reader.readAsText(file);
  });
}

const STUDENT_CSV_HEADERS = ["UID", "Name", "Phone Number", "Email ID"];

function downloadStudentTemplate(isOffline = false) {
  const headers = isOffline ? [...STUDENT_CSV_HEADERS, "Location"] : STUDENT_CSV_HEADERS;
  const csv = [headers].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "student-data-template.csv";
  a.click();
}

// ─── Drive Expenses ─────────────────────────────────────────────────────────

const CATEGORY_KEYS = ["venue", "travel", "accommodation", "food"];
const CATEGORY_LABELS = { venue: "Venue", travel: "Travel", accommodation: "Accommodation", food: "Food" };

const emptyExpenseCategories = () =>
  CATEGORY_KEYS.reduce((acc, k) => ({ ...acc, [k]: { items: [] } }), {});

function sumCategory(items) {
  return (items ?? []).reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
}

function expenseGrandTotal(expenseDoc) {
  if (!expenseDoc?.categories) return 0;
  return CATEGORY_KEYS.reduce((s, k) => s + sumCategory(expenseDoc.categories[k]?.items), 0);
}

// Storage path: driveExpenses/{examId}/{category}/{timestamp}_{sanitizedFileName}
function uploadReceipt(examId, category, file, onProgress) {
  return new Promise((resolve, reject) => {
    const path = `driveExpenses/${examId}/${category}/${Date.now()}_${file.name.replace(/[^\w.\-]/g, "_")}`;
    const task = uploadBytesResumable(ref(storage, path), file);
    task.on(
      "state_changed",
      snap => onProgress && onProgress(Math.round((snap.bytesTransferred / snap.totalBytes) * 100)),
      reject,
      async () => resolve({ url: await getDownloadURL(task.snapshot.ref), path })
    );
  });
}

function deleteReceipt(path) {
  return path ? deleteObject(ref(storage, path)).catch(() => {}) : Promise.resolve();
}

// Generate tags based on exam type, date, kind (Mock/Main), batch, cycle
function genTags(exam, allExams) {
  if (NO_TAG_TYPES.includes(exam.type)) return { mockTag: "—", mainTag: "—" };
  const isPOA = ["Placement Online Assessment", "Preliminary Online Assessment", "DSA Assessment"].includes(exam.type);
  const isOffline = OFFLINE_EXAM_TYPES.includes(exam.type);
  const usesBW = usesBatchWeek(exam.type);

  const wMock = usesBW ? getWeek(exam.mainStartDate, allExams) : null;
  const wMain = wMock;
  const batch = usesBW ? getBatch(exam, allExams) : null;
  const batchStr = `B${batch}`;
  const cycle = exam.cycle ? `CYCLE-${exam.cycle}` : null;

  let mockTag = "—";
  let mainTag = "—";

  if (!usesBW) {
    // No Week/Batch/Cycle for this type (e.g. Competency Offline) — identify by Drive Date instead.
    const slug = (exam.type || "").trim().toUpperCase().replace(/\s+/g, "_").slice(0, 20);
    mockTag = exam.mockStartDate ? `ACADEMY_${slug}_MOCK_${exam.mockStartDate.replace(/-/g, "")}` : "—";
    mainTag = exam.mainStartDate ? `ACADEMY_${slug}_MAIN_${exam.mainStartDate.replace(/-/g, "")}` : "—";
  } else if (isPOA) {
    mockTag = wMock ? `ACADEMY_PLACEMENT_ELIGIBILITY_MOCK_PRELIMS+DSA_W${wMock}` : "—";
    mainTag = wMain ? `ACADEMY_PLACEMENT_ELIGIBILITY_MAIN_PRELIMS+DSA_${batchStr}_W${wMain}` : "—";
  } else if (isOffline) {
    mockTag = wMock ? `ACADEMY_PLACEMENT_ELIGIBILITY_MOCK_OFFLINEDRIVE_W${wMock}${cycle ? `_${cycle}` : ""}` : "—";
    mainTag = wMain ? `ACADEMY_PLACEMENT_ELIGIBILITY_MAIN_OFFLINEDRIVE_${batchStr}_W${wMain}${cycle ? `_${cycle}` : ""}` : "—";
  } else {
    // Generic fallback for custom exam titles
    const slug = (exam.type || "").trim().toUpperCase().replace(/\s+/g, "_").slice(0, 20);
    mockTag = wMock ? `ACADEMY_${slug}_MOCK_W${wMock}` : "—";
    mainTag = wMain ? `ACADEMY_${slug}_MAIN_${batchStr}_W${wMain}` : "—";
  }

  return { mockTag, mainTag };
}

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

// Compact "which drive is this" label for Drive Expenses' exam pickers/columns — always
// includes the exam category (shortened for the default preset) so multiple Offline-style
// categories (Offline Placement Exam, Competency Offline, ...) with overlapping cycle
// numbers stay distinguishable, and falls back to the drive date when Cycle isn't set yet.
function examShortLabel(ex) {
  if (!ex) return "—";
  const typeLabel = ex.type === "Offline Placement Exam" ? "Offline" : (ex.type || "Exam");
  const cyclePart = ex.cycle ? `Cycle ${ex.cycle}` : (ex.mainStartDate ? fmtDate(ex.mainStartDate) : "");
  return cyclePart ? `${typeLabel} · ${cyclePart}` : typeLabel;
}

function fmtDateRange(start, end) {
  if (!start) return "—";
  if (!end || end === start) return fmtDate(start);
  return `${fmtDate(start)} – ${fmtDate(end)}`;
}

function fmtDateTimeRange(startDate, endDate, slot) {
  const [t1, t2] = slot ? slot.split(" – ") : [];
  const start = startDate ? `${fmtDate(startDate)}${t1 ? `, ${t1}` : ""}` : "—";
  const sameDay = !endDate || endDate === startDate;
  const end = sameDay
    ? (t2 || null)
    : (endDate ? `${fmtDate(endDate)}${t2 ? `, ${t2}` : ""}` : null);
  return end ? `${start} – ${end}` : start;
}

// Returns { startLine, endLine } pairing each date with its time from the slot string.
function timeAgo(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function friendlyAuthError(code) {
  const map = {
    "auth/invalid-email": "Enter a valid email address.",
    "auth/user-not-found": "No account found with this email.",
    "auth/wrong-password": "Incorrect password.",
    "auth/invalid-credential": "Incorrect email or password. First time here? Create an account below.",
    "auth/email-already-in-use": "An account with this email already exists. Sign in instead, or use Forgot password if you don't remember it.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/too-many-requests": "Too many attempts. Please try again later.",
    "auth/network-request-failed": "Network error. Check your connection and try again.",
    "auth/operation-not-allowed": "Email/password sign-in is not enabled. Contact the super admin.",
    "auth/reregister-wrong-password": "This email is already registered. Enter the same password you used when you first registered.",
    // Firestore (not Auth) error code, surfaced here because handleRegister reuses this same
    // mapper for its catch. Hit when accessRequests/{email} already exists — most often because
    // this email already has access (an admin approved it, or assigned a role directly) — since
    // the security rules only let a non-admin *create* a new request, not overwrite an existing
    // one. That's a signal worth naming instead of showing the raw Firestore code.
    "permission-denied": "This email already has access or a pending request — try signing in instead.",
  };
  return map[code] || `Something went wrong (${code || "unknown"}). Please try again.`;
}

function fmtDateTimeLines(startDate, endDate, slot) {
  const [t1, t2] = slot ? slot.split(" – ") : [];
  const startLine = startDate ? `${fmtDate(startDate)}${t1 ? `,  ${t1}` : ""}` : "—";
  const sameDay = !endDate || endDate === startDate;
  const endLine = sameDay
    ? (t2 ? t2 : null)
    : (endDate ? `${fmtDate(endDate)}${t2 ? `,  ${t2}` : ""}` : null);
  return { startLine, endLine, sameDay };
}

function parseCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  if (!lines.length) return { headers: [], rows: [] };
  const splitRow = (line) => {
    const result = [];
    let cur = "";
    let inQ = false;
    for (const ch of line) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) { result.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    result.push(cur.trim());
    return result;
  };
  const headers = splitRow(lines[0]);
  const rows = lines.slice(1).filter(l => l.trim()).map(line => {
    const vals = splitRow(line);
    const row = {};
    headers.forEach((h, i) => { row[h] = vals[i] ?? ""; });
    return row;
  });
  return { headers, rows };
}

const INIT_EXAMS = [
  {
    id: 1, type: "Placement Online Assessment",
    requireMock: true,
    mockTitle: "", mainTitle: "",
    mockStartDate: "2026-05-20", mockEndDate: "2026-05-21",
    mainStartDate: "2026-05-23", mainEndDate: "2026-05-24",
    mockSlot: "9:00 AM – 11:00 AM", mainSlot: "2:00 PM – 4:00 PM",
    bucket: "New Students Only", poc: "Riya S.", status: "upcoming", cycle: "",
    mockTagOverride: "", mainTagOverride: ""
  },
  {
    id: 2, type: "Offline Placement Exam",
    requireMock: true,
    mockTitle: "", mainTitle: "",
    mockStartDate: "2026-05-27", mockEndDate: "2026-05-27",
    mainStartDate: "2026-05-30", mainEndDate: "2026-05-31",
    mockSlot: "11:00 AM – 1:00 PM", mainSlot: "2:00 PM – 4:00 PM",
    bucket: "Old + New (Mixed)", poc: "Arjun K.", status: "upcoming", cycle: "9",
    mockTagOverride: "", mainTagOverride: ""
  },
  {
    id: 3, type: "Placement Online Assessment",
    requireMock: true,
    mockTitle: "", mainTitle: "",
    mockStartDate: "2026-04-15", mockEndDate: "2026-04-15",
    mainStartDate: "2026-04-18", mainEndDate: "2026-04-18",
    mockSlot: "9:00 AM – 11:00 AM", mainSlot: "11:00 AM – 1:00 PM",
    bucket: "Old Students Only", poc: "Meena R.", status: "completed", cycle: "",
    mockTagOverride: "", mainTagOverride: ""
  },
];

const INIT_CONFIGS = [
  { id: 1, examType: "Placement Online Assessment", label: "POA Config v3 – Apr 2026", date: "2026-04-18", configLink: "https://platform.example.com/config/poa-v3", notes: "Full 3-section config. Section 1: Aptitude, Section 2: Technical, Section 3: Domain.", sections: ["Aptitude", "Technical", "Domain"], active: true },
  { id: 2, examType: "Placement Online Assessment", label: "POA Config v2 – Feb 2026", date: "2026-02-07", configLink: "https://platform.example.com/config/poa-v2", notes: "Updated domain section only.", sections: ["Aptitude", "Technical", "Domain"], active: false },
  { id: 3, examType: "Offline Placement Exam", label: "Offline Config v1 – Mar 2026", date: "2026-03-14", configLink: "https://platform.example.com/config/offline-v1", notes: "Standard offline drive config.", sections: ["Technical"], active: true },
  { id: 4, examType: "Aptitude Test", label: "APT Config v1 – Jan 2026", date: "2026-01-10", configLink: "https://platform.example.com/config/apt-v1", notes: "Aptitude only.", sections: ["Aptitude"], active: true },
];

const INIT_ASSESSMENTS = [
  { id: 1, examId: 3, label: "ACADEMY_PLACEMENT_ELIGIBILITY_MAIN_PRELIMS_DSA_B1_W17", type: "Main", link: "https://platform.example.com/asst/poa-w17-main", configLink: "https://platform.example.com/config/poa-v2", date: "2026-04-18", students: 118 },
  { id: 2, examId: 3, label: "ACADEMY_PLACEMENT_ELIGIBILITY_MOCK_PRELIMS_DSA_W17", type: "Mock", link: "https://platform.example.com/asst/poa-w17-mock", configLink: "https://platform.example.com/config/poa-v2", date: "2026-04-18", students: 118 },
];

const INIT_UPLOADS = [
  {
    id: 1, examId: 3, fileName: "students_poa_apr2026.csv", uploadedAt: "2026-04-15",
    headers: ["UID", "Name", "Email", "Phone", "YOG"],
    rows: [
      { UID: "N001", Name: "Aisha Patel",  Email: "aisha.p@academy.in",  Phone: "9876543210", YOG: "2026", _status: "registered" },
      { UID: "N002", Name: "Rohan Mehta",  Email: "rohan.m@academy.in",  Phone: "9876543211", YOG: "2026", _status: "registered" },
      { UID: "N003", Name: "Kavya Nair",   Email: "kavya.n@academy.in",  Phone: "9876543212", YOG: "2025", _status: "registered" },
      { UID: "N001", Name: "Aisha Patel",  Email: "aisha.p@academy.in",  Phone: "9876543210", YOG: "2026", _status: "duplicate" },
    ]
  },
  {
    id: 2, examId: 2, fileName: "students_offline_may2026.csv", uploadedAt: "2026-05-20",
    headers: ["UID", "Name", "Email", "Phone", "YOG"],
    rows: [
      { UID: "N004", Name: "Dev Sharma", Email: "dev.s@academy.in", Phone: "9876543213", YOG: "2026", _status: "registered" },
      { UID: "N005", Name: "Priya Rao",  Email: "priya.r@academy.in", Phone: "9876543214", YOG: "2025", _status: "registered" },
    ]
  },
];

// ─── Tracker CSV Import Utilities ─────────────────────────────────────────────
const MONTH_MAP = {
  jan:1,january:1,feb:2,february:2,mar:3,march:3,apr:4,april:4,
  may:5,jun:6,june:6,jul:7,july:7,aug:8,august:8,sep:9,september:9,
  oct:10,october:10,nov:11,november:11,dec:12,december:12
};

function parseRawCSVRows(text) {
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nx = text[i+1];
    if (inQ) {
      if (ch === '"' && nx === '"') { field += '"'; i++; }
      else if (ch === '"') { inQ = false; }
      else { field += ch === '\n' ? ' ' : ch; }
    } else {
      if (ch === '"') { inQ = true; }
      else if (ch === ',') { row.push(field.trim()); field = ''; }
      else if (ch === '\n') { row.push(field.trim()); rows.push(row); row = []; field = ''; }
      else if (ch !== '\r') { field += ch; }
    }
  }
  if (field || row.length) { row.push(field.trim()); rows.push(row); }
  return rows;
}

function parseDateTimeCell(str, fallbackMonth = null) {
  if (!str || !str.trim()) return { date: null, time: null };
  let s = str.replace(/\|\|/g, ' ').replace(/(\d+)(st|nd|rd|th)\b/gi, '$1').replace(/\s+/g, ' ').trim();
  const tm = s.match(/\b(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])\b/);
  let time = null;
  if (tm) {
    time = `${tm[1]}:${tm[2] || '00'} ${tm[3].toUpperCase()}`;
    s = s.replace(tm[0], '').trim();
  }
  let day = null, month = null;
  for (const t of s.split(/[\s,]+/).filter(Boolean)) {
    const n = parseInt(t);
    if (!isNaN(n) && n >= 1 && n <= 31) day = n;
    else { const lc = t.toLowerCase().replace(/[.,]/g, ''); if (MONTH_MAP[lc]) month = MONTH_MAP[lc]; }
  }
  if (!month) month = fallbackMonth;
  if (!day || !month) return { date: null, time };
  const year = month === 12 ? 2025 : 2026;
  return { date: `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`, time };
}

function parseTrackerCSV(text) {
  const dataRows = parseRawCSVRows(text).slice(2).filter(r => r[0] && r[0].trim().startsWith('Week'));
  return dataRows.map(r => {
    const domainRaw = (r[4]  || '').trim();
    const domain    = domainRaw.toLowerCase();
    const mode    = (r[10] || '').trim();
    const mTag    = (r[17] || '').trim();
    const xTag    = (r[24] || '').trim();
    const isOffline = mode === 'Offline' || mTag.includes('OFFLINEDRIVE') || xTag.includes('OFFLINEDRIVE');
    const type = isOffline ? 'Offline Placement Exam'
      : domain.includes('prelims+dsa') || domain.includes('placement online assessment') ? 'Placement Online Assessment'
      : domain.includes('dsa') ? 'DSA Assessment'
      : domain.includes('prelims') ? 'Preliminary Online Assessment'
      : 'Placement Online Assessment';

    const mS = parseDateTimeCell(r[13]);
    const mE = parseDateTimeCell(r[14], mS.date ? parseInt(mS.date.split('-')[1]) : null);
    const xS = parseDateTimeCell(r[20]);
    const xE = parseDateTimeCell(r[21], xS.date ? parseInt(xS.date.split('-')[1]) : null);
    const cycleM = (mTag + xTag).match(/CYCLE-(\d+)/i);
    return {
      type,
      requireMock: !!(mS.date),
      mockTitle: (r[12] || '').trim() || 'Mock Assessment',
      mainTitle: (r[19] || '').trim(),
      mockStartDate: mS.date || '', mockEndDate: mE.date || '',
      mainStartDate: xS.date || '', mainEndDate: xE.date || '',
      mockSlot: (mS.time && mE.time) ? `${mS.time} – ${mE.time}` : '',
      mainSlot: (xS.time && xE.time) ? `${xS.time} – ${xE.time}` : '',
      cycle:  cycleM ? cycleM[1] : '',
      mockTagOverride: mTag,
      mainTagOverride: xTag,
      status: 'completed',
      notifiedOps: true,
    };
  });
}

// ─── Design Tokens ────────────────────────────────────────────────────────────
const C = {
  bg: "#f5f4f0",
  surface: "#ffffff",
  surfaceAlt: "#f0ede8",
  border: "#e0dbd2",
  text: "#1a1714",
  muted: "#8a8278",
  accent: "#c8521a",
  accentLight: "#f5ebe3",
  accentDark: "#9c3d10",
  blue: "#1a5fa8",
  blueLight: "#e3edf8",
  green: "#1a7a3f",
  greenLight: "#e3f2eb",
  yellow: "#8a6a00",
  yellowLight: "#faf3d6",
  red: "#a81a2a",
  redLight: "#f8e3e6",
};

// ─── Shared Components ────────────────────────────────────────────────────────

function Badge({ children, color = "gray" }) {
  const map = {
    gray: { bg: C.surfaceAlt, color: C.muted, border: C.border },
    orange: { bg: C.accentLight, color: C.accent, border: "#e8c4a8" },
    blue: { bg: C.blueLight, color: C.blue, border: "#c0d8f0" },
    green: { bg: C.greenLight, color: C.green, border: "#b8e0cc" },
    yellow: { bg: C.yellowLight, color: C.yellow, border: "#e8d888" },
    red: { bg: C.redLight, color: C.red, border: "#f0c0c8" },
  };
  const s = map[color] || map.gray;
  return (
    <span style={{ background: s.bg, color: s.color, border: `1px solid ${s.border}`, borderRadius: 4, padding: "2px 9px", fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", display: "inline-block" }}>
      {children}
    </span>
  );
}

function Btn({ children, onClick, variant = "primary", size = "md", disabled, icon }) {
  const vars = {
    primary: { bg: C.accent, color: "#fff", border: C.accentDark, hover: C.accentDark },
    secondary: { bg: C.surface, color: C.text, border: C.border },
    ghost: { bg: "transparent", color: C.muted, border: "transparent" },
    blue: { bg: C.blue, color: "#fff", border: "#134d8a" },
    green: { bg: C.green, color: "#fff", border: "#145e30" },
    danger: { bg: C.red, color: "#fff", border: "#8a1520" },
  };
  const v = vars[variant] || vars.primary;
  const pad = size === "sm" ? "5px 12px" : size === "lg" ? "11px 24px" : "8px 18px";
  const fs = size === "sm" ? 12 : size === "lg" ? 15 : 13;
  return (
    <button onClick={onClick} disabled={disabled} style={{
      background: v.bg, color: v.color, border: `1px solid ${v.border}`,
      borderRadius: 7, padding: pad, fontSize: fs, fontWeight: 600,
      cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.45 : 1,
      fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6,
      transition: "all 0.15s", letterSpacing: 0.2
    }}>
      {icon && <span>{icon}</span>}{children}
    </button>
  );
}

function Field({ label, value, onChange, type = "text", options, placeholder, disabled, hint }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>{label}</label>
      {options ? (
        <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled}
          style={{ background: disabled ? C.surfaceAlt : C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "9px 12px", fontSize: 13, color: value ? C.text : C.muted, fontFamily: "inherit", outline: "none", cursor: disabled ? "not-allowed" : "auto" }}>
          <option value="">Select…</option>
          {options.map(o => <option key={o.v || o} value={o.v || o}>{o.l || o}</option>)}
        </select>
      ) : (
        <input type={type} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} disabled={disabled}
          style={{ background: disabled ? C.surfaceAlt : C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "9px 12px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none" }} />
      )}
      {hint && <span style={{ fontSize: 11, color: C.muted }}>{hint}</span>}
    </div>
  );
}

function TimeSlotField({ label, value, onChange }) {
  const parse = (v) => {
    if (!v) return { sh: "", sm: "00", sp: "AM", eh: "", em: "00", ep: "AM" };
    const m = v.match(/(\d+):(\d+)\s*(AM|PM)\s*[–-]\s*(\d+):(\d+)\s*(AM|PM)/i);
    if (m) return { sh: m[1], sm: m[2], sp: m[3].toUpperCase(), eh: m[4], em: m[5], ep: m[6].toUpperCase() };
    return { sh: "", sm: "00", sp: "AM", eh: "", em: "00", ep: "AM" };
  };

  const init = parse(value);
  const [sh, setSh] = useState(init.sh);
  const [sm, setSm] = useState(init.sm);
  const [sp, setSp] = useState(init.sp);
  const [eh, setEh] = useState(init.eh);
  const [em, setEm] = useState(init.em);
  const [ep, setEp] = useState(init.ep);

  const toMin = (h, m, p) => {
    let hr = parseInt(h) || 0;
    if (p === "PM" && hr !== 12) hr += 12;
    if (p === "AM" && hr === 12) hr = 0;
    return hr * 60 + (parseInt(m) || 0);
  };

  const fromMin = (total) => {
    total = ((total % 1440) + 1440) % 1440;
    const hr = Math.floor(total / 60);
    const min = total % 60;
    const p = hr >= 12 ? "PM" : "AM";
    let h12 = hr % 12;
    if (h12 === 0) h12 = 12;
    return { h: String(h12), m: String(min).padStart(2, "0"), p };
  };

  const build = (sh, sm, sp, eh, em, ep) =>
    sh ? `${sh}:${sm} ${sp} – ${eh}:${em} ${ep}` : "";

  const updateStart = (nsh, nsm, nsp) => {
    setSh(nsh); setSm(nsm); setSp(nsp);
    onChange(build(nsh, nsm, nsp, eh, em, ep));
  };

  const updateEnd = (neh, nem, nep) => {
    setEh(neh); setEm(nem); setEp(nep);
    onChange(build(sh, sm, sp, neh, nem, nep));
  };

  const inStyle = { width: 48, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "8px 0", fontSize: 14, fontFamily: "inherit", textAlign: "center", outline: "none", color: C.text };

  const PBtn = ({ active, label, onClick }) => (
    <button type="button" onClick={onClick} style={{
      background: active ? C.accent : C.surfaceAlt, color: active ? "#fff" : C.muted,
      border: `1px solid ${active ? C.accent : C.border}`,
      borderRadius: 6, padding: "7px 11px", fontSize: 11, fontWeight: 700,
      cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s"
    }}>{label}</button>
  );

  const TimeRow = ({ h, m, p, onH, onM, onP }) => (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <input type="text" value={h} onChange={e => onH(e.target.value.replace(/\D/g, "").slice(0, 2))} placeholder="9" maxLength={2} style={inStyle} />
      <span style={{ fontWeight: 800, color: C.muted, fontSize: 16 }}>:</span>
      <input type="text" value={m} onChange={e => onM(e.target.value.replace(/\D/g, "").slice(0, 2))} placeholder="00" maxLength={2} style={inStyle} />
      <PBtn active={p === "AM"} label="AM" onClick={() => onP("AM")} />
      <PBtn active={p === "PM"} label="PM" onClick={() => onP("PM")} />
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>{label}</label>
      <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
        <div>
          <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.6, marginBottom: 6 }}>START TIME</div>
          <TimeRow h={sh} m={sm} p={sp} onH={v => updateStart(v, sm, sp)} onM={v => updateStart(sh, v, sp)} onP={v => updateStart(sh, sm, v)} />
        </div>
        <div>
          <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.6, marginBottom: 6 }}>END TIME <span style={{ color: C.accent, fontWeight: 600, fontSize: 9 }}>· auto +1 hr, editable</span></div>
          <TimeRow h={eh} m={em} p={ep} onH={v => updateEnd(v, em, ep)} onM={v => updateEnd(eh, v, ep)} onP={v => updateEnd(eh, em, v)} />
        </div>
      </div>
    </div>
  );
}

function AssessmentDateTimeField({ startDate, endDate, slot, onStartDate, onEndDate, onSlot }) {
  const parse = (v) => {
    if (!v) return { sh: "", sm: "00", sp: "AM", eh: "", em: "00", ep: "AM" };
    const m = v.match(/(\d+):(\d+)\s*(AM|PM)\s*[–-]\s*(\d+):(\d+)\s*(AM|PM)/i);
    if (m) return { sh: m[1], sm: m[2], sp: m[3].toUpperCase(), eh: m[4], em: m[5], ep: m[6].toUpperCase() };
    return { sh: "", sm: "00", sp: "AM", eh: "", em: "00", ep: "AM" };
  };

  const init = parse(slot);
  const [sh, setSh] = useState(init.sh);
  const [sm, setSm] = useState(init.sm);
  const [sp, setSp] = useState(init.sp);
  const [eh, setEh] = useState(init.eh);
  const [em, setEm] = useState(init.em);
  const [ep, setEp] = useState(init.ep);

  const toMin = (h, m, p) => {
    let hr = parseInt(h) || 0;
    if (p === "PM" && hr !== 12) hr += 12;
    if (p === "AM" && hr === 12) hr = 0;
    return hr * 60 + (parseInt(m) || 0);
  };

  const fromMin = (total) => {
    total = ((total % 1440) + 1440) % 1440;
    const hr = Math.floor(total / 60);
    const min = total % 60;
    const p = hr >= 12 ? "PM" : "AM";
    let h12 = hr % 12;
    if (h12 === 0) h12 = 12;
    return { h: String(h12), m: String(min).padStart(2, "0"), p };
  };

  const build = (sh, sm, sp, eh, em, ep) => sh ? `${sh}:${sm} ${sp} – ${eh}:${em} ${ep}` : "";

  const updateStart = (nsh, nsm, nsp) => {
    setSh(nsh); setSm(nsm); setSp(nsp);
    onSlot(build(nsh, nsm, nsp, eh, em, ep));
  };

  const updateEnd = (neh, nem, nep) => {
    setEh(neh); setEm(nem); setEp(nep);
    onSlot(build(sh, sm, sp, neh, nem, nep));
  };

  const inStyle = { width: 44, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "8px 0", fontSize: 13, fontFamily: "inherit", textAlign: "center", outline: "none", color: C.text };
  const dateStyle = { flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "8px 10px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none" };
  const pbtn = (active, label, onClick) => (
    <button type="button" onClick={onClick} style={{
      background: active ? C.accent : C.surface, color: active ? "#fff" : C.muted,
      border: `1px solid ${active ? C.accent : C.border}`,
      borderRadius: 6, padding: "7px 10px", fontSize: 11, fontWeight: 700,
      cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s"
    }}>{label}</button>
  );

  const today = new Date().toISOString().slice(0, 10);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div>
        <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.6, marginBottom: 6 }}>START DATE & TIME</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="date" value={startDate} min={today} onChange={e => onStartDate(e.target.value)} style={dateStyle} />
          <input type="text" value={sh} onChange={e => updateStart(e.target.value.replace(/\D/g, "").slice(0, 2), sm, sp)} placeholder="9" maxLength={2} style={inStyle} />
          <span style={{ fontWeight: 800, color: C.muted, fontSize: 15 }}>:</span>
          <input type="text" value={sm} onChange={e => updateStart(sh, e.target.value.replace(/\D/g, "").slice(0, 2), sp)} placeholder="00" maxLength={2} style={inStyle} />
          {pbtn(sp === "AM", "AM", () => updateStart(sh, sm, "AM"))}
          {pbtn(sp === "PM", "PM", () => updateStart(sh, sm, "PM"))}
        </div>
      </div>
      <div>
        <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.6, marginBottom: 6 }}>END DATE & TIME</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="date" value={endDate} min={today} onChange={e => onEndDate(e.target.value)} style={dateStyle} />
          <input type="text" value={eh} onChange={e => updateEnd(e.target.value.replace(/\D/g, "").slice(0, 2), em, ep)} placeholder="9" maxLength={2} style={inStyle} />
          <span style={{ fontWeight: 800, color: C.muted, fontSize: 15 }}>:</span>
          <input type="text" value={em} onChange={e => updateEnd(eh, e.target.value.replace(/\D/g, "").slice(0, 2), ep)} placeholder="00" maxLength={2} style={inStyle} />
          {pbtn(ep === "AM", "AM", () => updateEnd(eh, em, "AM"))}
          {pbtn(ep === "PM", "PM", () => updateEnd(eh, em, "PM"))}
        </div>
      </div>
    </div>
  );
}

function Card({ children, style = {}, onClick }) {
  return (
    <div onClick={onClick} style={{
      background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12,
      padding: 20, ...style, cursor: onClick ? "pointer" : "default"
    }}>{children}</div>
  );
}

function Modal({ title, children, onClose, width = 560 }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(26,23,20,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ background: C.surface, borderRadius: 16, border: `1px solid ${C.border}`, width: "100%", maxWidth: width, maxHeight: "90vh", overflow: "auto", boxShadow: "0 24px 64px rgba(0,0,0,0.18)" }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontWeight: 800, fontSize: 16, color: C.text }}>{title}</span>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: C.muted, lineHeight: 1 }}>×</button>
        </div>
        <div style={{ padding: 24 }}>{children}</div>
      </div>
    </div>
  );
}

function Divider() { return <div style={{ borderTop: `1px solid ${C.border}`, margin: "16px 0" }} />; }

function ImportCSVModal({ onClose, onImport }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [importing, setImporting] = useState(false);
  const [done, setDone] = useState(false);

  const handleFile = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = parseTrackerCSV(ev.target.result);
        if (!parsed.length) { setError('No valid rows found. Make sure this is the Master Tracker CSV.'); return; }
        setRows(parsed); setError('');
      } catch (err) { setError('Failed to parse: ' + err.message); }
    };
    reader.readAsText(file);
  };

  const handleImport = async () => {
    setImporting(true);
    try { await onImport(rows); setDone(true); }
    catch (err) { setError('Import failed: ' + err.message); setImporting(false); }
  };

  return (
    <Modal title="Import Assessments from CSV" onClose={onClose} width={720}>
      {done ? (
        <div style={{ textAlign: 'center', padding: '32px 0' }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}>✅</div>
          <div style={{ fontSize: 18, fontWeight: 800, color: C.text, marginBottom: 8 }}>{rows.length} assessments imported!</div>
          <div style={{ color: C.muted, fontSize: 13, marginBottom: 24 }}>All records saved to Firestore. Week numbers will now be correct.</div>
          <Btn onClick={onClose}>Close</Btn>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div style={{ background: C.blueLight, border: `1px solid #c0d8f0`, borderRadius: 10, padding: '12px 16px', fontSize: 13, color: C.blue }}>
            Upload the <b>Academy Placements Master Tracker CSV</b>. Each row becomes one exam. Existing tags are preserved as overrides.
          </div>
          <div>
            <label style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8 }}>SELECT CSV FILE</label>
            <input type="file" accept=".csv" onChange={handleFile} style={{ display: 'block', marginTop: 8, fontSize: 13, color: C.text }} />
          </div>
          {error && <div style={{ background: '#fff0f0', border: '1px solid #f0c0c8', borderRadius: 8, padding: '10px 14px', color: C.red, fontSize: 13 }}>{error}</div>}
          {rows && (
            <>
              <div style={{ background: C.surfaceAlt, borderRadius: 10, border: `1px solid ${C.border}`, overflow: 'hidden' }}>
                <div style={{ padding: '10px 16px', borderBottom: `1px solid ${C.border}`, display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontWeight: 700, fontSize: 13, color: C.text }}>{rows.length} rows parsed</span>
                  <span style={{ fontSize: 12, color: C.muted }}>— showing first 5</span>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                    <thead>
                      <tr style={{ background: C.surface }}>
                        {['Type','Main Start','Main End','Mock Start','Main Tag'].map(h => (
                          <th key={h} style={{ padding: '8px 10px', textAlign: 'left', fontWeight: 700, color: C.muted, borderBottom: `1px solid ${C.border}`, whiteSpace: 'nowrap' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice(0, 5).map((r, i) => (
                        <tr key={i} style={{ borderBottom: `1px solid ${C.border}` }}>
                          <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{r.type === 'Offline Placement Exam' ? 'Offline' : 'POA'}</td>
                          <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{r.mainStartDate || '—'}</td>
                          <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{r.mainEndDate || '—'}</td>
                          <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{r.mockStartDate || '—'}</td>
                          <td style={{ padding: '7px 10px', fontFamily: 'monospace', color: C.accentDark, fontSize: 10, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.mainTagOverride || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                <Btn variant="secondary" onClick={onClose}>Cancel</Btn>
                <Btn onClick={handleImport} disabled={importing}>
                  {importing ? 'Importing…' : `Import all ${rows.length} assessments`}
                </Btn>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

function LinkChip({ url, label }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 5, background: C.blueLight, color: C.blue, border: `1px solid #c0d8f0`, borderRadius: 6, padding: "4px 10px", fontSize: 12, fontWeight: 600, textDecoration: "none" }}>
      🔗 {label}
    </a>
  );
}

function EmptyState({ icon, title, sub }) {
  return (
    <div style={{ textAlign: "center", padding: "48px 24px", color: C.muted }}>
      <div style={{ fontSize: 40, marginBottom: 12 }}>{icon}</div>
      <div style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 6 }}>{title}</div>
      <div style={{ fontSize: 13 }}>{sub}</div>
    </div>
  );
}

// ─── Drive Expense form (shared by ExamDetailsPage's embedded entry point and ExpensesPage) ──

const inputS = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "8px 10px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none", width: "100%", boxSizing: "border-box" };
const PR_STATUS_OPTIONS = ["Raised", "Approved", "Rejected", "Review needed", "NA"];
const COMMUTE_PLAN_OPTIONS = ["Bus", "Flight", "Train", "Local Commute"];
const PAYMENT_CATEGORY_OPTIONS = ["MMT Wallet", "Petty Cash"];
const PETTY_CASH_MODE_OPTIONS = ["Cash", "UPI"];
const CASH_MEMO_OPTIONS = ["Yes", "No"];
const CLAIM_STATUS_OPTIONS = ["Submitted", "Approved", "Rejected", "Review Needed"];
const expTh = { fontSize: 10, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: C.muted, textAlign: "left", padding: "8px 10px", whiteSpace: "nowrap" };
const expTd = { padding: "6px 8px", borderTop: `1px solid ${C.border}`, verticalAlign: "middle" };

function DrivePocCell({ pocs, disabled, onChange }) {
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState("");
  const closePopup = () => { setAdding(false); setInput(""); };
  const addPoc = () => {
    const v = input.trim();
    if (v && !(pocs || []).includes(v)) onChange([...(pocs || []), v]);
    closePopup();
  };
  const removePoc = (name) => onChange((pocs || []).filter(p => p !== name));
  return (
    <>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
        {(pocs || []).map(p => (
          <span key={p} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: C.accentLight, border: `1px solid ${C.border}`, borderRadius: 999, padding: "2px 4px 2px 8px", fontSize: 11, fontWeight: 600, color: C.text }}>
            {p}
            {!disabled && <button onClick={() => removePoc(p)} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 12, lineHeight: 1, padding: "0 2px" }}>×</button>}
          </span>
        ))}
        {!disabled && (
          <button type="button" onClick={() => setAdding(true)} style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 999, width: 22, height: 22, cursor: "pointer", fontSize: 14, fontWeight: 700, color: C.accent, fontFamily: "inherit", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: 0 }}>+</button>
        )}
      </div>
      {adding && (
        <Modal title="Add Drive POC" onClose={closePopup} width={360}>
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <input autoFocus style={inputS} placeholder="Enter name" value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addPoc(); } }} />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <Btn variant="secondary" onClick={closePopup}>Cancel</Btn>
              <Btn onClick={addPoc}>Add</Btn>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

// onCommit (optional) lets a caller persist edits as they happen: it's fired immediately after
// onChange for discrete fields (selects, dates, receipt actions), and on blur for free-typed
// text/number fields — so autosave doesn't fire on every keystroke. Callers that only want a
// local draft (e.g. the exam-details form, saved via its own explicit Save button) omit it.
function ExpenseLineItemRow({ item, catKey, examId, locationOptions, disabled, onChange, onCommit, onRemove, leadingCells }) {
  const isVenue = catKey === "venue";
  const isTravel = catKey === "travel";
  const commitBlur = () => onCommit?.();
  const changeAndCommit = (patch) => { onChange(patch); onCommit?.(patch); };
  const handleFile = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    onChange({ uploading: true, uploadProgress: 0 });
    try {
      const { url, path } = await uploadReceipt(examId, catKey, file, pct => onChange({ uploadProgress: pct }));
      changeAndCommit({ receiptUrl: url, receiptPath: path, uploading: false });
    } catch {
      onChange({ uploading: false });
    }
  };
  const removeReceipt = async () => {
    if (item.receiptPath) await deleteReceipt(item.receiptPath);
    changeAndCommit({ receiptUrl: "", receiptPath: "" });
  };

  const amountCell = (
    <td style={{ ...expTd, minWidth: 100 }}>
      <input style={inputS} type="number" min="0" placeholder="₹" value={item.amount} disabled={disabled}
        onChange={e => onChange({ amount: e.target.value })} onBlur={commitBlur} />
    </td>
  );
  const dateCell = (
    <td style={{ ...expTd, minWidth: 150 }}>
      <input style={inputS} type="date" value={item.date || ""} disabled={disabled}
        onChange={e => changeAndCommit({ date: e.target.value })} />
    </td>
  );
  const locationCell = (
    <td style={{ ...expTd, minWidth: 130 }}>
      <select style={inputS} value={item.location || ""} disabled={disabled}
        onChange={e => changeAndCommit({ location: e.target.value })}>
        <option value=""></option>
        {locationOptions.map(l => <option key={l} value={l}>{l}</option>)}
      </select>
    </td>
  );
  const receiptCell = (
    <td style={{ ...expTd, minWidth: 120, fontSize: 11 }}>
      {item.receiptUrl ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <a href={item.receiptUrl} target="_blank" rel="noreferrer" style={{ color: C.accent, textDecoration: "underline" }}>Receipt</a>
          {!disabled && <button onClick={removeReceipt} style={{ background: "none", border: "none", cursor: "pointer", color: C.red }}>✕</button>}
        </div>
      ) : item.uploading ? (
        <span style={{ color: C.muted }}>Uploading… {item.uploadProgress || 0}%</span>
      ) : !disabled ? (
        <label style={{ color: C.accent, cursor: "pointer", textDecoration: "underline" }}>
          Attach receipt
          <input type="file" accept="image/*,.pdf" style={{ display: "none" }} onChange={handleFile} />
        </label>
      ) : <span style={{ color: C.muted }}>—</span>}
    </td>
  );
  const removeCell = (
    <td style={{ ...expTd, width: 32, textAlign: "center" }}>
      {!disabled && (
        <button onClick={onRemove} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15, lineHeight: 1 }}>✕</button>
      )}
    </td>
  );

  if (isTravel) {
    return (
      <tr>
        {leadingCells}
        <td style={{ ...expTd, minWidth: 180 }}>
          <DrivePocCell pocs={item.drivePocs} disabled={disabled} onChange={drivePocs => changeAndCommit({ drivePocs })} />
        </td>
        {locationCell}
        {dateCell}
        <td style={{ ...expTd, minWidth: 180 }}>
          <input style={inputS} placeholder="Purpose" value={item.purpose || ""} disabled={disabled}
            onChange={e => onChange({ purpose: e.target.value })} onBlur={commitBlur} />
        </td>
        {amountCell}
        <td style={{ ...expTd, minWidth: 130 }}>
          <select style={inputS} value={item.commutePlan || ""} disabled={disabled}
            onChange={e => changeAndCommit({ commutePlan: e.target.value })}>
            <option value=""></option>
            {COMMUTE_PLAN_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </td>
        <td style={{ ...expTd, minWidth: 140 }}>
          <select style={inputS} value={item.paymentCategory || ""} disabled={disabled}
            onChange={e => changeAndCommit({ paymentCategory: e.target.value, paymentMode: e.target.value === "Petty Cash" ? item.paymentMode : "" })}>
            <option value=""></option>
            {PAYMENT_CATEGORY_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </td>
        <td style={{ ...expTd, minWidth: 130 }}>
          {item.paymentCategory === "Petty Cash" ? (
            <select style={inputS} value={item.paymentMode || ""} disabled={disabled}
              onChange={e => changeAndCommit({ paymentMode: e.target.value })}>
              <option value=""></option>
              {PETTY_CASH_MODE_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          ) : (
            <span style={{ fontSize: 12, color: C.muted }}>—</span>
          )}
        </td>
        <td style={{ ...expTd, minWidth: 130 }}>
          <select style={inputS} value={item.cashMemoNeeded || ""} disabled={disabled}
            onChange={e => changeAndCommit({ cashMemoNeeded: e.target.value })}>
            <option value=""></option>
            {CASH_MEMO_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </td>
        <td style={{ ...expTd, minWidth: 100 }}>
          <input style={inputS} placeholder="Claim ID" value={item.claimId || ""} disabled={disabled}
            onChange={e => onChange({ claimId: e.target.value })} onBlur={commitBlur} />
        </td>
        <td style={{ ...expTd, minWidth: 150 }}>
          <select style={inputS} value={item.claimIdStatus || ""} disabled={disabled}
            onChange={e => changeAndCommit({ claimIdStatus: e.target.value })}>
            <option value=""></option>
            {CLAIM_STATUS_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </td>
        {receiptCell}
        {removeCell}
      </tr>
    );
  }

  return (
    <tr>
      {leadingCells}
      <td style={{ ...expTd, minWidth: 180 }}>
        {isVenue ? (
          <input style={inputS} placeholder="Venue name (college/hall)" value={item.venueName || ""} disabled={disabled}
            onChange={e => onChange({ venueName: e.target.value })} onBlur={commitBlur} />
        ) : (
          <input style={inputS} placeholder="Description" value={item.description} disabled={disabled}
            onChange={e => onChange({ description: e.target.value })} onBlur={commitBlur} />
        )}
      </td>
      {amountCell}
      {!isVenue && dateCell}
      {locationCell}
      {isVenue && (
        <>
          <td style={{ ...expTd, minWidth: 140 }}>
            <input style={inputS} placeholder="Vendor Name" value={item.vendorName || ""} disabled={disabled}
              onChange={e => onChange({ vendorName: e.target.value })} onBlur={commitBlur} />
          </td>
          <td style={{ ...expTd, minWidth: 110 }}>
            <input style={inputS} placeholder="Vendor ID" value={item.vendorId || ""} disabled={disabled}
              onChange={e => onChange({ vendorId: e.target.value })} onBlur={commitBlur} />
          </td>
          <td style={{ ...expTd, minWidth: 100 }}>
            <input style={inputS} placeholder="PR ID" value={item.prId || ""} disabled={disabled}
              onChange={e => onChange({ prId: e.target.value })} onBlur={commitBlur} />
          </td>
          <td style={{ ...expTd, minWidth: 150 }}>
            <select style={inputS} value={item.prStatus || ""} disabled={disabled}
              onChange={e => changeAndCommit({ prStatus: e.target.value })}>
              <option value=""></option>
              {PR_STATUS_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </td>
        </>
      )}
      {receiptCell}
      {removeCell}
    </tr>
  );
}

// Column headings for the expense line-item tables — shared by the embedded form section,
// the Expense Tracker page table, and its edit/add popup so every rendering of a row is labeled.
function ExpenseTableHeaderRow({ catKey, showExamCol }) {
  const isVenue = catKey === "venue";
  const isTravel = catKey === "travel";
  return (
    <tr style={{ background: C.surfaceAlt }}>
      {showExamCol && <th style={expTh}>Exam / Cycle</th>}
      {isTravel ? (
        <>
          <th style={expTh}>Drive POC</th>
          <th style={expTh}>Location</th>
          <th style={expTh}>Date</th>
          <th style={expTh}>Purpose</th>
          <th style={expTh}>Amount</th>
          <th style={expTh}>Commute Plan</th>
          <th style={expTh}>Payment Category</th>
          <th style={expTh}>Payment Mode</th>
          <th style={expTh}>Cash Memo Needed</th>
          <th style={expTh}>Claim ID</th>
          <th style={expTh}>Claim ID Status</th>
        </>
      ) : (
        <>
          <th style={expTh}>{isVenue ? "Venue Name" : "Description"}</th>
          <th style={expTh}>Amount</th>
          {!isVenue && <th style={expTh}>Date</th>}
          <th style={expTh}>Location</th>
          {isVenue && (
            <>
              <th style={expTh}>Vendor Name</th>
              <th style={expTh}>Vendor ID</th>
              <th style={expTh}>PR ID</th>
              <th style={expTh}>PR Status</th>
            </>
          )}
        </>
      )}
      <th style={expTh}>Receipt</th>
      <th style={expTh}></th>
    </tr>
  );
}

function ExpenseCategorySection({ catKey, items, examId, locationOptions, disabled, onChange }) {
  const addItem = () => onChange([...items, {
    id: crypto.randomUUID(), description: "", amount: "", location: "",
    venueName: "", vendorName: "", vendorId: "", prId: "", prStatus: "",
    drivePocs: [], commutePlan: "", paymentCategory: "", paymentMode: "", purpose: "", cashMemoNeeded: "", claimId: "", claimIdStatus: "",
    date: "", receiptUrl: "", receiptPath: "", addedAt: new Date().toISOString(),
  }]);
  const removeItem = (id) => onChange(items.filter(it => it.id !== id));
  const updateItem = (id, patch) => onChange(items.map(it => it.id === id ? { ...it, ...patch } : it));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end" }}>
        {!disabled && <Btn size="sm" variant="ghost" onClick={addItem}>+ Add item</Btn>}
      </div>
      {items.length === 0 ? (
        <div style={{ fontSize: 12, color: C.muted, fontStyle: "italic" }}>No {CATEGORY_LABELS[catKey].toLowerCase()} items yet</div>
      ) : (
        <div style={{ overflowX: "auto", border: `1px solid ${C.border}`, borderRadius: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <ExpenseTableHeaderRow catKey={catKey} />
            </thead>
            <tbody>
              {items.map(item => (
                <ExpenseLineItemRow key={item.id} item={item} catKey={catKey} examId={examId} locationOptions={locationOptions}
                  disabled={disabled} onChange={patch => updateItem(item.id, patch)} onRemove={() => removeItem(item.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ExpenseFormModal({ exam, expenseDoc, onSave, onClose, canWrite }) {
  const [categories, setCategories] = useState(() => {
    const base = emptyExpenseCategories();
    if (!expenseDoc?.categories) return base;
    return CATEGORY_KEYS.reduce((acc, k) => ({ ...acc, [k]: { items: (expenseDoc.categories[k]?.items || []).map(it => ({ ...it })) } }), base);
  });
  const [status, setStatus] = useState(expenseDoc?.status || "draft");
  const [saving, setSaving] = useState(false);
  const [activeCategory, setActiveCategory] = useState(CATEGORY_KEYS[0]);

  const locationOptions = exam?.locations || [];
  const disabled = !canWrite || status === "final";
  const grandTotal = CATEGORY_KEYS.reduce((s, k) => s + sumCategory(categories[k].items), 0);

  const handleSave = async () => {
    setSaving(true);
    try {
      const cleaned = CATEGORY_KEYS.reduce((acc, k) => ({
        ...acc,
        [k]: {
          items: categories[k].items
            .filter(it => it.description || it.amount || it.venueName || it.vendorName || it.vendorId || it.prId
              || it.purpose || it.claimId || (it.drivePocs && it.drivePocs.length > 0))
            .map(({ uploading, uploadProgress, ...rest }) => ({ ...rest, amount: parseFloat(rest.amount) || 0 })),
        },
      }), {});
      await onSave(cleaned, status);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={`Drive Expenses — ${exam?.type || ""}${exam?.cycle ? ` (Cycle ${exam.cycle})` : ""}`} onClose={onClose} width={1080}>
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 12, color: C.muted }}>
            {exam?.locations?.length > 0 ? `Locations: ${exam.locations.join(", ")}` : "No locations declared on this exam yet"}
          </div>
          <Badge color={status === "final" ? "green" : "gray"}>{status === "final" ? "Final" : "Draft"}</Badge>
        </div>

        <Divider />

        <div style={{ display: "flex", gap: 4 }}>
          {CATEGORY_KEYS.map(k => {
            const catTotal = sumCategory(categories[k].items);
            return (
              <button key={k} onClick={() => setActiveCategory(k)} style={{
                flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 2,
                background: "none", border: "none", borderBottom: `2px solid ${activeCategory === k ? C.accent : "transparent"}`,
                marginBottom: -2, padding: "8px 6px", cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s",
              }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: activeCategory === k ? C.accent : C.text }}>{CATEGORY_LABELS[k]}</span>
                <span style={{ fontSize: 11, color: C.muted }}>{catTotal > 0 ? `₹${catTotal.toLocaleString("en-IN")}` : "—"}</span>
              </button>
            );
          })}
        </div>

        <ExpenseCategorySection catKey={activeCategory} items={categories[activeCategory].items} examId={exam?.id}
          locationOptions={locationOptions} disabled={disabled}
          onChange={items => setCategories(c => ({ ...c, [activeCategory]: { items } }))} />

        <div style={{ background: C.surfaceAlt, borderRadius: 8, padding: 14, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.text }}>Grand Total</span>
          <span style={{ fontSize: 18, fontWeight: 800, color: C.text }}>₹{grandTotal.toLocaleString("en-IN")}</span>
        </div>

        {canWrite && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
            <button
              onClick={() => setStatus(s => s === "final" ? "draft" : "final")}
              style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, color: C.accent, padding: 0 }}
            >
              {status === "final" ? "Reopen as Draft" : "Mark as Final"}
            </button>
            <Btn onClick={handleSave} disabled={saving}>{saving ? "Saving…" : "Save"}</Btn>
          </div>
        )}
      </div>
    </Modal>
  );
}

// ─── Page: Exam Details ───────────────────────────────────────────────────────

// Exam Title field: preset chips + free-type input
function ExamTitleField({ value, onChange, existingCategories = [] }) {
  // Presets plus every category POCs have actually used so far (custom ones included) —
  // picking an existing category should never require retyping it from scratch.
  const chips = [...EXAM_TITLE_PRESETS, ...existingCategories.filter(c => c && !EXAM_TITLE_PRESETS.includes(c))];
  const [custom, setCustom] = useState(!chips.includes(value) && value !== "");
  const isChip = chips.includes(value);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Exam Category</label>
      {/* Existing category chips */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {chips.map(p => (
          <button key={p} type="button" onClick={() => { onChange(p); setCustom(false); }} style={{
            background: value === p && !custom ? C.accent : C.surfaceAlt,
            color: value === p && !custom ? "#fff" : C.text,
            border: `1px solid ${value === p && !custom ? C.accent : C.border}`,
            borderRadius: 7, padding: "7px 14px", fontSize: 13, fontWeight: 600,
            cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s"
          }}>{p}</button>
        ))}
        <button type="button" onClick={() => { setCustom(true); if (isChip) onChange(""); }} style={{
          background: custom ? C.accentLight : C.surfaceAlt,
          color: custom ? C.accentDark : C.muted,
          border: `1px solid ${custom ? C.accent : C.border}`,
          borderRadius: 7, padding: "7px 14px", fontSize: 13, fontWeight: 600,
          cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s"
        }}>+ Create New Category</button>
      </div>
      {/* Free-type input shown when creating a brand-new category */}
      {custom && (
        <input
          autoFocus
          type="text" value={isChip ? "" : value} onChange={e => onChange(e.target.value)}
          placeholder="Type new exam category…"
          style={{ background: C.surface, border: `1px solid ${C.accent}`, borderRadius: 7, padding: "9px 12px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none" }}
        />
      )}
    </div>
  );
}

function ExamDetailsPage({ domainLists, onSaveTabDomains, exams, onSaveExam, onDeleteExam, onUndoDelete, onNotify, onCancelExam, uploads, onAddUpload, onDeleteUpload, role, notifications, onAddNotification, onMarkNotifRead, onMarkAllNotifsRead, currentUserEmail, expenses, onSaveExpense }) {
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState(null);
  const [originalForm, setOriginalForm] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [deletedExam, setDeletedExam] = useState(null);
  const [savedExam, setSavedExam] = useState(null);
  const [notifying, setNotifying] = useState(false);
  const [notifySent, setNotifySent] = useState(false);
  const [confirmNotify, setConfirmNotify] = useState(null);
  const [confirmCancel, setConfirmCancel] = useState(null);
  const [expenseModalExam, setExpenseModalExam] = useState(null);
  const [programTab, setProgramTab] = useState("online");
  const [showDomains, setShowDomains] = useState(false);
  const [domainInput, setDomainInput] = useState("");
  const [confirmDeleteDomain, setConfirmDeleteDomain] = useState(null);
  const tabDomains = domainsForTab(domainLists, programTab);
  const addDomain = () => {
    const name = domainInput.trim();
    if (!name) return;
    if (!tabDomains.some(d => d.toLowerCase() === name.toLowerCase())) onSaveTabDomains(programTab, [...tabDomains, name]);
    setDomainInput("");
  };
  // Custom exam categories (anything the user typed into "Exam Category" that isn't one of the
  // fixed presets) get their own tab, derived live from whatever's actually been saved.
  const customCategoryIds = [...new Set(exams.map(e => getExamCategoryHead(e)).filter(id => id !== "online" && id !== "offline"))].sort();
  // Every exam type ever saved, so the Add/Edit Exam modal can offer existing categories
  // (including custom ones) as chips instead of forcing a retype.
  const allExamTypes = [...new Set(exams.map(e => e.type).filter(Boolean))].sort();
  const PROGRAMS = [
    { id: "online",  label: "Online" },
    { id: "offline", label: "Offline" },
    ...customCategoryIds.map(id => ({ id, label: id })),
  ];
  const emptyForm = { type: "", requireMock: true, mockTitle: "", mainTitle: "", mockStartDate: "", mockEndDate: "", mainStartDate: "", mainEndDate: "", mockSlot: "", mainSlot: "", cycle: "", locations: [], domain: "", program: "online" };
  const [form, setForm] = useState(emptyForm);
  const [locationInput, setLocationInput] = useState("");
  const [filter, setFilter] = useState("all");
  const [filterCategory, setFilterCategory] = useState("");
  const [filterDateStart, setFilterDateStart] = useState("");
  const [filterDateEnd, setFilterDateEnd] = useState("");
  const [filterCompleteness, setFilterCompleteness] = useState("");
  const [sortOrder, setSortOrder] = useState("desc");
  const [filterNotified, setFilterNotified] = useState("");
  const [expanded, setExpanded] = useState({});
  const [page, setPage] = useState(1);
  const [pendingStudentFile, setPendingStudentFile] = useState(null);
  const [confirmDeleteUpload, setConfirmDeleteUpload] = useState(null);
  const [deletedUpload, setDeletedUpload] = useState(null);
  const [uploadedResult, setUploadedResult] = useState(null);
  const [studentViewModal, setStudentViewModal] = useState(null);
  const [studentViewTab, setStudentViewTab] = useState("all");
  const [studentViewPage, setStudentViewPage] = useState(1);
  const [studentViewSearch, setStudentViewSearch] = useState("");
  const fileRefs = useRef({});
  const modalFileRef = useRef(null);
  const notifRef = useRef(null);
  const [showNotifs, setShowNotifs] = useState(false);
  const [highlightedExamId, setHighlightedExamId] = useState(null);

  useEffect(() => { setPage(1); }, [filter, filterCategory, filterDateStart, filterDateEnd, filterCompleteness, filterNotified, sortOrder, programTab]);

  useEffect(() => {
    if (!showNotifs) return;
    const handler = (e) => { if (notifRef.current && !notifRef.current.contains(e.target)) setShowNotifs(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showNotifs]);

  const [showImport, setShowImport] = useState(false);

  const openNew = () => {
    // Opening "Add Exam" from a custom category's tab pre-fills that category so it doesn't have to be retyped.
    const prefillType = (programTab !== "online" && programTab !== "offline") ? programTab : "";
    setForm({ ...emptyForm, type: prefillType, program: deriveProgramForType(prefillType) });
    setEditing(null); setOriginalForm(null); setPendingStudentFile(null); setLocationInput(""); setShowModal(true);
  };
  const openEdit = (ex) => { setForm({ ...emptyForm, ...ex }); setEditing(ex.id); setOriginalForm({ ...emptyForm, ...ex }); setPendingStudentFile(null); setLocationInput(""); setShowModal(true); };

  const handleImportCSV = async (rows) => {
    await Promise.all(rows.map(r => addDoc(collection(db, "exams"), r)));
  };

  // Used for week/batch preview in the form
  const previewExam = { ...form, id: editing || -1 };
  const previewAllExams = editing
    ? exams.map(e => e.id === editing ? previewExam : e)
    : [...exams, previewExam];

  const save = async () => {
    const isEdit = !!editing;
    const contentRelevantChanged = isEdit && originalForm && (
      form.type !== originalForm.type ||
      form.mockStartDate !== originalForm.mockStartDate ||
      form.mockEndDate !== originalForm.mockEndDate ||
      form.mockSlot !== originalForm.mockSlot ||
      form.mainStartDate !== originalForm.mainStartDate ||
      form.mainEndDate !== originalForm.mainEndDate ||
      form.mainSlot !== originalForm.mainSlot
    );
    const trimmedType = (form.type || "").trim();
    const formToSave = { ...form, type: trimmedType, program: deriveProgramForType(trimmedType) };
    const savedId = await onSaveExam(formToSave, editing);
    if (pendingStudentFile) {
      const r = await handleUploadFile(savedId, pendingStudentFile, uploads, onAddUpload, isOffline, form.locations || []);
      setPendingStudentFile(null);
      if (r) setUploadedResult(r);
    }
    setShowModal(false);
    setSavedExam({ ...formToSave, id: savedId, _isEdit: isEdit, _notifyContent: !isEdit || contentRelevantChanged });
    setNotifySent(false);
    await onAddNotification({
      type: isEdit ? "exam_updated" : "exam_added",
      examId: savedId,
      examType: form.type,
      summary: isEdit ? `Exam details updated: ${form.type}` : `New exam requested: ${form.type}`,
      createdAt: new Date().toISOString(),
      createdBy: currentUserEmail || "",
      read: false,
    });
  };

  const clearFilters = () => { setFilterCategory(""); setFilterDateStart(""); setFilterDateEnd(""); setFilterCompleteness(""); setFilterNotified(""); };
  const hasFilters = filterCategory || filterDateStart || filterDateEnd || filterCompleteness || filterNotified;

  const navigateToExam = (examId) => {
    const exam = exams.find(e => e.id === examId);
    if (!exam) { setShowNotifs(false); return; }
    const targetProgram = getExamCategoryHead(exam);
    const allInProgram = exams
      .filter(e => getExamCategoryHead(e) === targetProgram)
      .sort((a, b) => {
        const diff = (a.mainStartDate || "").localeCompare(b.mainStartDate || "");
        return sortOrder === "asc" ? diff : -diff;
      });
    const idx = allInProgram.findIndex(e => e.id === examId);
    const targetPage = idx >= 0 ? Math.ceil((idx + 1) / PAGE_SIZE) : 1;
    setProgramTab(targetProgram);
    setFilter("all");
    clearFilters();
    setPage(targetPage);
    setExpanded(prev => ({ ...prev, [examId]: true }));
    setHighlightedExamId(examId);
    setShowNotifs(false);
    setTimeout(() => setHighlightedExamId(null), 3000);
  };

  useEffect(() => {
    if (!highlightedExamId) return;
    const timer = setTimeout(() => {
      const el = document.getElementById(`exam-row-${highlightedExamId}`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    return () => clearTimeout(timer);
  }, [highlightedExamId]);

  // Unique exam categories derived from actual data, scoped to current tab
  const examCategories = [...new Set(exams.filter(e => getExamCategoryHead(e) === programTab).map(e => e.type).filter(Boolean))];

  const filtered = exams.filter(e => {
    if (getExamCategoryHead(e) !== programTab) return false;
    if (filter !== "all" && getExamStatus(e) !== filter) return false;
    if (filterCategory && e.type !== filterCategory) return false;
    if (filterDateStart && !(e.mainStartDate && e.mainStartDate >= filterDateStart)) return false;
    if (filterDateEnd && !(e.mainStartDate && e.mainStartDate <= filterDateEnd)) return false;
    if (filterCompleteness) {
      const { isComplete } = getCompletenessInfo(e);
      if (filterCompleteness === "complete" && !isComplete) return false;
      if (filterCompleteness === "incomplete" && isComplete) return false;
    }
    if (filterNotified) {
      if (filterNotified === "notified" && !e.notifiedOps) return false;
      if (filterNotified === "not-notified" && e.notifiedOps) return false;
    }
    return true;
  }).sort((a, b) => {
    const da = a.mainStartDate || "", db2 = b.mainStartDate || "";
    const dateDiff = da.localeCompare(db2);
    if (dateDiff !== 0) return sortOrder === "asc" ? dateDiff : -dateDiff;
    const timeDiff = _slotStartMinutes(a.mainSlot) - _slotStartMinutes(b.mainSlot);
    return sortOrder === "asc" ? timeDiff : -timeDiff;
  });

  const PAGE_SIZE = 10;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const statusColor = { upcoming: "blue", completed: "green", flagged: "gray", cancelled: "red" };
  // Competency Online/Offline tabs show a POC-entered Domain instead of the (redundant,
  // same-as-the-tab) exam type, and a plain Date instead of Week/Batch badges.
  const isCompetencyTab = COMPETENCY_EXAM_TYPES.includes(programTab);

  const isPOA = ["Placement Online Assessment", "Preliminary Online Assessment", "DSA Assessment"].includes(form.type);
  const isOffline = OFFLINE_EXAM_TYPES.includes(form.type);
  const needsLocations = isOffline;
  const needsCycle = CYCLE_EXAM_TYPES.includes(form.type);
  // Domain options come from the list of the tab this exam lands in.
  const formType = (form.type || "").trim();
  const formDomains = formType ? domainsForTab(domainLists, getExamCategoryHead({ type: formType, program: deriveProgramForType(formType) })) : [];
  const formUsesBW = usesBatchWeek(form.type);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Exam Details</h1>
          <p style={{ color: C.muted, fontSize: 13, marginTop: 4 }}>All scheduled assessments. POC updates details here.</p>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {(role === "admin" || role === "content" || role === "super_admin") && (() => {
            const unreadCount = (notifications || []).filter(n => !n.read).length;
            const notifTypeMap = {
              exam_added:          { color: C.green,   bg: "#dcfce7", label: "New Request" },
              exam_updated:        { color: C.blue,    bg: C.blueLight, label: "Updated" },
              exam_cancelled:      { color: "#d97706", bg: "#fef3c7", label: "Cancelled" },
              exam_deleted:        { color: C.red,     bg: "#fee2e2", label: "Deleted" },
              config_link_updated: { color: "#7c3aed", bg: "#f5f3ff", label: "Config Updated" },
              config_link_reminder:{ color: "#d97706", bg: "#fef3c7", label: "Config Reminder" },
            };
            return (
              <div ref={notifRef} style={{ position: "relative" }}>
                <button
                  onClick={() => setShowNotifs(s => { if (!s) (notifications || []).filter(n => !n.read).forEach(n => onMarkNotifRead(n.id)); return !s; })}
                  style={{ position: "relative", background: showNotifs ? C.accentLight : C.surface, border: `1.5px solid ${showNotifs ? C.accent : C.border}`, borderRadius: 10, padding: "8px 11px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={showNotifs ? C.accent : C.text} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                  {unreadCount > 0 && (
                    <span style={{ position: "absolute", top: -5, right: -5, background: "#ef4444", color: "#fff", borderRadius: "50%", width: 18, height: 18, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 800, border: "2px solid #fff" }}>
                      {unreadCount > 9 ? "9+" : unreadCount}
                    </span>
                  )}
                </button>
                {showNotifs && (
                  <div style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", width: 380, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 8px 32px rgba(0,0,0,0.12)", zIndex: 500, overflow: "hidden" }}>
                    <div style={{ padding: "13px 16px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: 800, fontSize: 14, color: C.text }}>Notifications</span>
                      {(notifications || []).length > 0 && <button onClick={onMarkAllNotifsRead} style={{ background: "none", border: "none", fontSize: 11, fontWeight: 700, color: C.accent, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>Mark all read</button>}
                    </div>
                    <div style={{ maxHeight: 420, overflowY: "auto" }}>
                      {!(notifications || []).length ? (
                        <div style={{ padding: "36px 16px", textAlign: "center", color: C.muted, fontSize: 13 }}>No notifications yet</div>
                      ) : (notifications || []).map((n, i) => {
                        const tc = notifTypeMap[n.type] || { color: C.muted, bg: C.surfaceAlt, label: "Update" };
                        const isLast = i === notifications.length - 1;
                        return (
                          <div key={n.id} onClick={() => n.examId && navigateToExam(n.examId)} style={{ padding: "12px 16px", borderBottom: isLast ? "none" : `1px solid ${C.border}`, background: "#fff", display: "flex", gap: 12, alignItems: "flex-start", cursor: n.examId ? "pointer" : "default" }}>
                            <div style={{ width: 34, height: 34, borderRadius: "50%", background: tc.bg, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                              {n.type === "exam_added"          && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>}
                              {n.type === "exam_updated"        && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>}
                              {n.type === "exam_cancelled"      && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>}
                              {n.type === "exam_deleted"        && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>}
                              {n.type === "config_link_updated" && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>}
                              {n.type === "config_link_reminder"&& <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>}
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4, lineHeight: 1.4 }}>{n.summary}</div>
                              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                                <span style={{ fontSize: 10, fontWeight: 700, color: tc.color, background: tc.bg, borderRadius: 4, padding: "2px 6px" }}>{tc.label}</span>
                                <span style={{ fontSize: 11, color: C.muted }}>{timeAgo(n.createdAt)}</span>
                                {n.createdBy && <span style={{ fontSize: 11, color: C.muted }}>by {n.createdBy.split("@")[0]}</span>}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
          {can(role, "exam.write") && (
            <div style={{ display: 'flex', gap: 10 }}>
              <Btn variant="secondary" size="lg" onClick={() => setShowImport(true)}>Import CSV</Btn>
              <Btn onClick={openNew} icon="+" size="lg">Add Exam</Btn>
            </div>
          )}
        </div>
      </div>

      {/* Program tabs */}
      <div style={{ display: "flex", gap: 2, marginBottom: 24, borderBottom: `2px solid ${C.border}` }}>
        {PROGRAMS.map(p => (
          <button key={p.id} onClick={() => { setProgramTab(p.id); setFilterCategory(""); }} style={{
            background: "none", border: "none", borderBottom: `2px solid ${programTab === p.id ? C.accent : "transparent"}`,
            marginBottom: -2, padding: "8px 20px", fontSize: 13, fontWeight: 700, cursor: "pointer",
            color: programTab === p.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s",
          }}>{p.label}</button>
        ))}
        {can(role, "exam.write") && (
          <div style={{ marginLeft: "auto", alignSelf: "center", paddingBottom: 6 }}>
            <Btn variant="secondary" size="sm" onClick={() => setShowDomains(true)}>Manage Domains</Btn>
          </div>
        )}
      </div>

      {showImport && <ImportCSVModal onClose={() => setShowImport(false)} onImport={handleImportCSV} />}

      {showDomains && (
        <Modal title={`Domains — ${PROGRAMS.find(p => p.id === programTab)?.label || programTab}`} onClose={() => { setShowDomains(false); setDomainInput(""); }} width={460}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ fontSize: 13, color: C.muted }}>Domains for exams in this tab. These appear in the Domain dropdown when adding or editing an exam here.</div>
            <div style={{ display: "flex", flexDirection: "column", border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden" }}>
              {tabDomains.length === 0 && <div style={{ padding: "10px 12px", fontSize: 13, color: C.muted, fontStyle: "italic" }}>No domains yet</div>}
              {tabDomains.map((d, i) => (
                <div key={d} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 12px", fontSize: 13, color: C.text, borderTop: i ? `1px solid ${C.border}` : "none" }}>
                  <span>{d}</span>
                  <button onClick={() => setConfirmDeleteDomain(d)} title="Remove domain" style={{ background: "none", border: "none", cursor: "pointer", color: C.red, padding: 4, display: "flex" }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
                  </button>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <input value={domainInput} onChange={e => setDomainInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter") addDomain(); }}
                style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "9px 12px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none" }} />
              <Btn onClick={addDomain} disabled={!domainInput.trim()} icon="+">Add</Btn>
            </div>
          </div>
        </Modal>
      )}

      {confirmDeleteDomain && (
        <Modal title="Remove Domain" onClose={() => setConfirmDeleteDomain(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: C.text, marginBottom: 6 }}>{confirmDeleteDomain}</div>
              <div style={{ fontSize: 13, color: C.muted }}>This removes it from the Domain dropdown. Exams already saved with this domain keep it.</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmDeleteDomain(null)}>Cancel</Btn>
              <Btn variant="danger" onClick={() => { onSaveTabDomains(programTab, tabDomains.filter(d => d !== confirmDeleteDomain)); setConfirmDeleteDomain(null); }}>Remove</Btn>
            </div>
          </div>
        </Modal>
      )}

      {/* Status tabs — reset category filter when switching to offline since it has one type */}
      <div style={{ display: "flex", gap: 4, marginBottom: 14, background: C.surfaceAlt, borderRadius: 8, padding: 4, width: "fit-content", border: `1px solid ${C.border}` }}>
        {["all", "upcoming", "completed", "cancelled"].map(f => (
          <button key={f} onClick={() => setFilter(f)} style={{
            background: filter === f ? C.surface : "transparent", border: "none",
            borderRadius: 6, padding: "6px 16px", fontSize: 12, fontWeight: 700, cursor: "pointer",
            color: filter === f ? C.text : C.muted, textTransform: "capitalize", fontFamily: "inherit",
            boxShadow: filter === f ? "0 1px 3px rgba(0,0,0,0.08)" : "none"
          }}>{f}</button>
        ))}
      </div>

      {/* Horizontal filter bar */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 20, flexWrap: "wrap", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: "12px 16px" }}>
        {/* Exam Category — only on Online tab (Offline has a single type) */}
        {programTab === "online" && <>
          <select value={filterCategory} onChange={e => setFilterCategory(e.target.value)} style={{ background: filterCategory ? "#eff6ff" : C.surface, border: `1.5px solid ${filterCategory ? "#3b82f6" : C.border}`, borderRadius: 7, padding: "7px 12px", fontSize: 13, color: filterCategory ? "#1d4ed8" : C.muted, fontFamily: "inherit", outline: "none", cursor: "pointer", minWidth: 210, fontWeight: filterCategory ? 700 : 400 }}>
            <option value="">All Exam Categories</option>
            {examCategories.map(cat => <option key={cat} value={cat}>{cat}</option>)}
          </select>
          <div style={{ width: 1, height: 28, background: C.border }} />
        </>}

        {/* Date range */}
        {(() => {
          const dateActive = filterDateStart || filterDateEnd;
          const activeInputStyle = { background: "#eff6ff", border: "1.5px solid #3b82f6", borderRadius: 7, padding: "7px 10px", fontSize: 13, color: "#1d4ed8", fontFamily: "inherit", outline: "none", fontWeight: 700 };
          const inactiveInputStyle = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "7px 10px", fontSize: 13, color: C.muted, fontFamily: "inherit", outline: "none" };
          return (
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", borderRadius: 8, background: dateActive ? "#eff6ff" : "transparent", border: `1.5px solid ${dateActive ? "#3b82f6" : "transparent"}` }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: dateActive ? "#1d4ed8" : C.muted, whiteSpace: "nowrap" }}>DATE</span>
              <input type="date" value={filterDateStart} onChange={e => setFilterDateStart(e.target.value)} style={filterDateStart ? activeInputStyle : inactiveInputStyle} />
              <span style={{ color: dateActive ? "#1d4ed8" : C.muted, fontSize: 13 }}>–</span>
              <input type="date" value={filterDateEnd} onChange={e => setFilterDateEnd(e.target.value)} style={filterDateEnd ? activeInputStyle : inactiveInputStyle} />
            </div>
          );
        })()}

        <div style={{ width: 1, height: 28, background: C.border }} />

        {/* Details Status */}
        <select value={filterCompleteness} onChange={e => setFilterCompleteness(e.target.value)} style={{ background: filterCompleteness ? "#eff6ff" : C.surface, border: `1.5px solid ${filterCompleteness ? "#3b82f6" : C.border}`, borderRadius: 7, padding: "7px 12px", fontSize: 13, color: filterCompleteness ? "#1d4ed8" : C.muted, fontFamily: "inherit", outline: "none", cursor: "pointer", fontWeight: filterCompleteness ? 700 : 400 }}>
          <option value="">Details — All</option>
          <option value="complete">Details Fully Filled</option>
          <option value="incomplete">Details Incomplete</option>
        </select>

        <div style={{ width: 1, height: 28, background: C.border }} />

        {/* Notification status */}
        <select value={filterNotified} onChange={e => setFilterNotified(e.target.value)} style={{ background: filterNotified ? "#eff6ff" : C.surface, border: `1.5px solid ${filterNotified ? "#3b82f6" : C.border}`, borderRadius: 7, padding: "7px 12px", fontSize: 13, color: filterNotified ? "#1d4ed8" : C.muted, fontFamily: "inherit", outline: "none", cursor: "pointer", fontWeight: filterNotified ? 700 : 400 }}>
          <option value="">All Notification Status</option>
          <option value="notified">Notified</option>
          <option value="not-notified">Not Notified</option>
        </select>

        <div style={{ width: 1, height: 28, background: C.border }} />

        {/* Sort order */}
        <div style={{ display: "flex", background: C.surfaceAlt, borderRadius: 7, border: `1px solid ${C.border}`, overflow: "hidden" }}>
          {[["desc", "Newest First"], ["asc", "Oldest First"]].map(([val, label]) => (
            <button key={val} onClick={() => setSortOrder(val)} style={{
              background: sortOrder === val ? C.accent : "transparent",
              color: sortOrder === val ? "#fff" : C.muted,
              border: "none", padding: "7px 14px", fontSize: 12, fontWeight: 700,
              cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap"
            }}>{label}</button>
          ))}
        </div>

        {hasFilters && (
          <button onClick={clearFilters} style={{ background: "#fee2e2", border: "1.5px solid #fca5a5", borderRadius: 7, padding: "7px 14px", fontSize: 12, fontWeight: 700, color: "#dc2626", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>Clear filters</button>
        )}
      </div>

      {filtered.length === 0 ? (
        <EmptyState icon="📋" title="No exams yet" sub="Click 'Add Exam' to schedule your first assessment." />
      ) : (
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                <th style={{ width: 4, padding: 0 }} />
                <th style={{ width: 28, padding: 0 }} />
                {[isCompetencyTab ? "Domain" : "Exam", isCompetencyTab ? "Date" : "W / B", "Mock", "Main", "Status", "Details", "Notified", "Students", ""].map(h => (
                  <th key={h} style={{ padding: "10px 14px", textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap" }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {paginated.map((ex, i) => {
                const examUsesBW = usesBatchWeek(ex.type);
                const wMain = examUsesBW ? getWeek(ex.mainStartDate, exams) : null;
                const batch = examUsesBW ? getBatch(ex, exams) : null;
                const { isComplete, missing } = getCompletenessInfo(ex);
                const amber = "#d97706";
                const examStatus = getExamStatus(ex);
                const isFlagged = examStatus === "flagged";
                const isCancelled = examStatus === "cancelled";
                const bizDays = businessDaysUntil(ex.mainStartDate);
                const urgentNotify = !ex.notifiedOps && isComplete && !isFlagged && !isCancelled && bizDays !== null && bizDays <= 7 && bizDays >= 0;
                const stripeColor = isCancelled ? "#f87171" : isFlagged ? "#cbd5e1" : urgentNotify ? "#ef4444" : isComplete ? C.green : amber;
                const isOpen = expanded[ex.id];
                const isLast = i === paginated.length - 1;
                const bdr = (isLast && !isOpen) ? "none" : `1px solid ${C.border}`;
                const tdS = { padding: "10px 14px", borderBottom: bdr, verticalAlign: "middle" };
                const dim = isFlagged || isCancelled;

                return (
                  <Fragment key={ex.id}>
                    <tr id={`exam-row-${ex.id}`} onClick={() => setExpanded(p => ({ ...p, [ex.id]: !p[ex.id] }))} style={{ cursor: "pointer", background: highlightedExamId === ex.id ? "#fef3c7" : isCancelled ? "#fff5f5" : "#fff", transition: "background 1.5s ease" }}>
                      <td style={{ width: 4, padding: 0, background: stripeColor, borderBottom: bdr }} />
                      <td style={{ ...tdS, width: 28, padding: "10px 6px", textAlign: "center" }}>
                        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" style={{ transform: isOpen ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s", display: "block", margin: "0 auto" }}>
                          <path d="M3 1l4 4-4 4" stroke={C.muted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </td>
                      <td style={{ ...tdS, fontWeight: 700, opacity: dim ? 0.55 : 1 }}>
                        {isCompetencyTab
                          ? (ex.domain || <span style={{ color: C.muted, fontWeight: 400, fontStyle: "italic" }}>No domain</span>)
                          : (ex.type === programTab ? "" : ex.type)}
                      </td>
                      <td style={{ ...tdS, opacity: dim ? 0.55 : 1 }}>
                        <div style={{ display: "flex", gap: 4 }}>
                          {!examUsesBW
                            ? <span style={{ fontSize: 12, color: C.muted }}>{fmtDate(ex.mainStartDate)}</span>
                            : <>
                                {!isCancelled && wMain && <Badge color="orange">W{wMain}</Badge>}
                                {!isCancelled && <Badge color="blue">B{batch}</Badge>}
                              </>}
                          {ex.cycle && <Badge color="yellow">C{ex.cycle}</Badge>}
                        </div>
                      </td>
                      <td style={{ ...tdS, opacity: dim ? 0.55 : 1 }}>
                        {ex.requireMock !== false
                          ? <>{(() => { const { startLine, endLine, sameDay } = fmtDateTimeLines(ex.mockStartDate, ex.mockEndDate, ex.mockSlot); return sameDay ? <div style={{ fontSize: 12 }}>{startLine}{endLine ? ` – ${endLine}` : ""}</div> : <><div style={{ fontSize: 12 }}>{startLine}</div><div style={{ fontSize: 11, color: C.muted }}>→ {endLine}</div></>; })()}</>
                          : <span style={{ color: C.muted, fontSize: 12 }}>—</span>}
                      </td>
                      <td style={{ ...tdS, opacity: dim ? 0.55 : 1 }}>
                        {(() => { const { startLine, endLine, sameDay } = fmtDateTimeLines(ex.mainStartDate, ex.mainEndDate, ex.mainSlot); return sameDay ? <div style={{ fontSize: 12 }}>{startLine}{endLine ? ` – ${endLine}` : ""}</div> : <><div style={{ fontSize: 12 }}>{startLine}</div><div style={{ fontSize: 11, color: C.muted }}>→ {endLine}</div></>; })()}
                      </td>
                      <td style={tdS}><Badge color={statusColor[examStatus] || "gray"}>{examStatus}</Badge></td>
                      <td style={tdS}>
                        {isComplete
                          ? <span title="All details complete" style={{ color: C.green, fontWeight: 800, fontSize: 15 }}>✓</span>
                          : <span title={`Missing: ${missing.join(", ")}`} style={{ color: amber, fontWeight: 700, cursor: "help", fontSize: 12 }}>⚠ {missing.length}</span>}
                      </td>
                      <td style={tdS} onClick={e => e.stopPropagation()}>
                        {ex.notifiedOps
                          ? <span style={{ fontSize: 11, fontWeight: 700, color: "#1d4ed8" }}>✓ Sent</span>
                          : can(role, "exam.notify") && isComplete && !isFlagged && !isCancelled
                            ? <button onClick={() => setConfirmNotify(ex)} style={{ background: urgentNotify ? "#ef4444" : C.accent, color: "#fff", border: "none", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>{urgentNotify ? "Notify Now!" : "Notify"}</button>
                            : <span style={{ color: C.muted, fontSize: 12 }}>—</span>}
                      </td>
                      <td style={tdS} onClick={e => e.stopPropagation()}>
                        {(() => {
                          const examUploads = uploads ? uploads.filter(u => u.examId === ex.id) : [];
                          const uniqueCount = examUploads.flatMap(u => u.rows).filter(r => r._status !== "duplicate").length;
                          return uniqueCount > 0
                            ? (can(role, "student.read") || can(role, "student.write"))
                              ? <button onClick={e => { e.stopPropagation(); setStudentViewModal(ex); setStudentViewTab("all"); setStudentViewPage(1); setStudentViewSearch(""); }} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 5 }}>
                                  <span style={{ fontWeight: 700, color: C.green, fontSize: 12 }}>{uniqueCount}</span>
                                  <span style={{ fontSize: 11, color: C.accent, fontWeight: 700 }}>View</span>
                                </button>
                              : <span style={{ fontWeight: 700, color: C.green, fontSize: 12 }}>{uniqueCount}</span>
                            : can(role, "student.write")
                              ? <button onClick={e => { e.stopPropagation(); setExpanded(p => ({ ...p, [ex.id]: true })); }} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: 600, color: C.accent }}>+ Add</button>
                              : <span style={{ color: C.muted, fontSize: 12 }}>—</span>;
                        })()}
                      </td>
                      <td style={{ ...tdS, textAlign: "right" }} onClick={e => e.stopPropagation()}>
                        {can(role, "exam.write") && <Btn size="sm" variant="secondary" onClick={() => openEdit(ex)}>Edit</Btn>}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={11} style={{ padding: 0, borderBottom: isLast ? "none" : `1px solid ${C.border}` }}>
                          <div style={{ padding: "14px 24px 16px 28px", background: C.surfaceAlt, borderTop: `1px solid ${C.border}` }}>
                            {OFFLINE_EXAM_TYPES.includes(ex.type) && ex.locations && ex.locations.length > 0 && (
                              <div style={{ marginBottom: 12 }}>
                                <div style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 4 }}>Exam Locations</div>
                                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                  {ex.locations.map(loc => (
                                    <span key={loc} style={{ fontSize: 12, fontWeight: 600, color: C.text, background: C.accentLight, borderRadius: 999, padding: "3px 10px" }}>{loc}</span>
                                  ))}
                                </div>
                              </div>
                            )}
                            {OFFLINE_EXAM_TYPES.includes(ex.type) && can(role, "expenses.read") && (() => {
                              const expenseDoc = (expenses || []).find(e => e.id === ex.id);
                              const total = expenseGrandTotal(expenseDoc);
                              return (
                                <div style={{ marginBottom: 12, display: "flex", alignItems: "center", justifyContent: "space-between", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 14px" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                    <span style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Drive Expenses</span>
                                    {expenseDoc ? (
                                      <>
                                        <span style={{ fontSize: 13, fontWeight: 800, color: C.text }}>₹{total.toLocaleString("en-IN")}</span>
                                        <Badge color={expenseDoc.status === "final" ? "green" : "gray"}>{expenseDoc.status === "final" ? "Final" : "Draft"}</Badge>
                                      </>
                                    ) : (
                                      <span style={{ fontSize: 12, color: C.muted }}>No expenses recorded yet</span>
                                    )}
                                  </div>
                                  <Btn size="sm" variant="secondary" onClick={e => { e.stopPropagation(); setExpenseModalExam(ex); }}>
                                    {can(role, "expenses.write") ? (expenseDoc ? "Edit Expenses" : "+ Add Expenses") : "View Expenses"}
                                  </Btn>
                                </div>
                              );
                            })()}
                            {/* Auto-generated tags */}
                            {(() => {
                              const { mockTag, mainTag } = genTags(ex, exams);
                              const hasMock = ex.requireMock !== false;
                              return (
                                <div style={{ display: "grid", gridTemplateColumns: hasMock ? "1fr 1fr" : "1fr", gap: 12, marginBottom: 12 }}>
                                  {hasMock && (
                                    <div>
                                      <div style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 4 }}>Mock Tag</div>
                                      <div style={{ fontFamily: "monospace", fontSize: 11, color: C.text, background: "#f1f5f9", border: `1px solid ${C.border}`, borderRadius: 5, padding: "5px 8px", wordBreak: "break-all" }}>{mockTag}</div>
                                    </div>
                                  )}
                                  <div>
                                    <div style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 4 }}>Main Tag</div>
                                    <div style={{ fontFamily: "monospace", fontSize: 11, color: C.text, background: "#f1f5f9", border: `1px solid ${C.border}`, borderRadius: 5, padding: "5px 8px", wordBreak: "break-all" }}>{mainTag}</div>
                                  </div>
                                </div>
                              );
                            })()}
                            {!isComplete && (
                              <div style={{ marginBottom: 12 }}>
                                <div style={{ fontSize: 10, fontWeight: 700, color: "#d97706", letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 5 }}>Missing fields — edit to complete</div>
                                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                                  {missing.map(m => <span key={m} style={{ fontSize: 11, fontWeight: 600, color: "#92400e", background: "#fef3c7", border: "1px solid #fcd34d", borderRadius: 4, padding: "3px 8px" }}>{m}</span>)}
                                </div>
                              </div>
                            )}
                            {isFlagged && (
                              <div style={{ fontSize: 11, color: C.muted, marginBottom: 10, display: "flex", alignItems: "center", gap: 5 }}>
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7" stroke={C.muted} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                                Flagged — Ops team was not notified before the exam.
                              </div>
                            )}
                            {urgentNotify && (
                              <div style={{ fontSize: 11, color: "#b91c1c", marginBottom: 10, display: "flex", alignItems: "center", gap: 5 }}>
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none"><path d="M12 2L2 20h20L12 2z" fill="#ef4444"/><path d="M12 9v4M12 16.5v.5" stroke="#fff" strokeWidth="2" strokeLinecap="round"/></svg>
                                Exam starts in {bizDays} working day{bizDays === 1 ? "" : "s"} — notify before it begins.
                              </div>
                            )}
                            {/* Student Data section */}
                            {can(role, "student.write") && (() => {
                              const examUploads = uploads ? uploads.filter(u => u.examId === ex.id) : [];
                              const clean = examUploads.flatMap(u => u.rows).filter(r => r._status !== "duplicate");
                              return (
                                <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 12, paddingTop: 12, marginBottom: 12 }}>
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                                    <div style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Student Data</div>
                                    {examUploads.length > 0 && (
                                      <button onClick={() => { setStudentViewModal(ex); setStudentViewTab("all"); setStudentViewPage(1); setStudentViewSearch(""); }} style={{ background: "none", border: "none", color: C.accent, fontSize: 11, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>
                                        View full data ({clean.length} students) →
                                      </button>
                                    )}
                                  </div>
                                  {examUploads.length > 0 && (
                                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                                      {examUploads.map(u => {
                                        const uClean = u.rows.filter(r => r._status !== "duplicate").length;
                                        const uDupes = u.rows.filter(r => r._status === "duplicate").length;
                                        return (
                                          <div key={u.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "3px 8px 3px 10px", fontSize: 11, color: C.muted }}>
                                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                                            <span>{u.fileName}</span>
                                            <span style={{ color: C.green, fontWeight: 700 }}>{uClean}</span>
                                            {uDupes > 0 && <span style={{ color: C.red, fontWeight: 700 }}>· {uDupes} dup</span>}
                                            <span>· {fmtDate(u.uploadedAt)}</span>
                                            <button onClick={e => { e.stopPropagation(); setConfirmDeleteUpload(u); }} style={{ background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: 4, cursor: "pointer", color: "#dc2626", display: "flex", alignItems: "center", padding: "2px 5px", marginLeft: 2 }} title="Delete this upload">
                                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
                                            </button>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                  <div style={{ display: "flex", gap: 8 }}>
                                    <input type="file" accept=".csv" ref={el => fileRefs.current[ex.id] = el} style={{ display: "none" }}
                                      onChange={e => { const f = e.target.files[0]; e.target.value = ""; handleUploadFile(ex.id, f, uploads, onAddUpload, OFFLINE_EXAM_TYPES.includes(ex.type), ex.locations || []).then(r => r && setUploadedResult(r)); }} />
                                    <Btn variant="secondary" size="sm" onClick={e => { e.stopPropagation(); fileRefs.current[ex.id]?.click(); }}>Upload CSV</Btn>
                                    <Btn variant="secondary" size="sm" onClick={e => e.stopPropagation()}>Source from Database</Btn>
                                    <button onClick={e => { e.stopPropagation(); downloadStudentTemplate(OFFLINE_EXAM_TYPES.includes(ex.type)); }} title="Download CSV template" style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 10px", fontSize: 11, fontWeight: 600, color: C.muted, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 5 }}>
                                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                                      Template
                                    </button>
                                  </div>
                                </div>
                              );
                            })()}
                            {can(role, "exam.write") && (
                              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                                {!isCancelled
                                  ? <Btn variant="secondary" size="sm" onClick={() => setConfirmCancel({ exam: ex, action: "cancel" })}>Cancel Exam</Btn>
                                  : <Btn variant="secondary" size="sm" onClick={() => setConfirmCancel({ exam: ex, action: "uncancel" })}>Restore</Btn>}
                                <Btn variant="danger" size="sm" onClick={() => setConfirmDelete(ex)}>Delete</Btn>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 16, padding: "0 2px" }}>
          <span style={{ fontSize: 12, color: C.muted }}>
            {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, filtered.length)} of {filtered.length} exams
          </span>
          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} style={{ border: `1px solid ${C.border}`, background: page === 1 ? C.surfaceAlt : "#fff", color: page === 1 ? C.muted : C.text, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: page === 1 ? "default" : "pointer", fontFamily: "inherit" }}>← Prev</button>
            {Array.from({ length: totalPages }, (_, i) => i + 1).map(n => (
              <button key={n} onClick={() => setPage(n)} style={{ border: `1px solid ${n === page ? C.accent : C.border}`, background: n === page ? C.accent : "#fff", color: n === page ? "#fff" : C.text, borderRadius: 6, padding: "5px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", minWidth: 32 }}>{n}</button>
            ))}
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} style={{ border: `1px solid ${C.border}`, background: page === totalPages ? C.surfaceAlt : "#fff", color: page === totalPages ? C.muted : C.text, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: page === totalPages ? "default" : "pointer", fontFamily: "inherit" }}>Next →</button>
          </div>
        </div>
      )}


      {savedExam && (
        <Modal title="" onClose={() => setSavedExam(null)} width={500}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>

            {/* Header */}
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <button
                onClick={() => { openEdit(savedExam); setSavedExam(null); }}
                title="Back to edit"
                style={{ width: 36, height: 36, borderRadius: "50%", background: C.surfaceAlt, border: `1px solid ${C.border}`, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0, padding: 0 }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.text} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>
              </button>
              <div style={{ width: 52, height: 52, borderRadius: "50%", background: C.greenLight, border: `2px solid #a8d5b8`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke={C.green} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </div>
              <div>
                <div style={{ fontWeight: 900, fontSize: 18, color: C.text }}>Exam Saved!</div>
                <div style={{ fontSize: 13, color: C.muted, marginTop: 2 }}>{savedExam.type}</div>
              </div>
            </div>

            {/* Completeness status */}
            {(() => {
              const { isComplete, missing } = getCompletenessInfo(savedExam);
              return isComplete ? (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.greenLight, border: `1px solid #a8d5b8`, borderRadius: 7, padding: "6px 12px" }}>
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><circle cx="6" cy="6" r="6" fill={C.green}/><path d="M3.5 6l1.8 1.8 3.2-3.6" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  <span style={{ fontSize: 12, fontWeight: 700, color: C.green }}>All details complete</span>
                </div>
              ) : (
                <div style={{ background: "#fffbeb", border: `1px solid #fcd34d`, borderRadius: 8, padding: "8px 12px" }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#d97706", marginBottom: 5 }}>⚠ {missing.length} field{missing.length > 1 ? "s" : ""} still missing — you can edit later to complete</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {missing.map(m => <span key={m} style={{ fontSize: 10, fontWeight: 600, color: "#92400e", background: "#fef3c7", border: "1px solid #fcd34d", borderRadius: 4, padding: "2px 6px" }}>{m}</span>)}
                  </div>
                </div>
              );
            })()}

            {/* Exam details summary */}
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 10 }}>Exam Summary</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {savedExam.requireMock !== false && (
                  <div style={{ display: "flex", gap: 10, fontSize: 12 }}>
                    <span style={{ color: C.muted, fontWeight: 700, minWidth: 52, fontSize: 11 }}>🧪 Mock</span>
                    <span style={{ color: C.text }}>{savedExam.mockTitle || <span style={{ color: C.muted, fontStyle: "italic" }}>No title</span>} &nbsp;·&nbsp; {fmtDateRange(savedExam.mockStartDate, savedExam.mockEndDate)} &nbsp;·&nbsp; {savedExam.mockSlot || <span style={{ color: C.muted, fontStyle: "italic" }}>No time</span>}</span>
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, fontSize: 12 }}>
                  <span style={{ color: C.muted, fontWeight: 700, minWidth: 52, fontSize: 11 }}>🚀 Main</span>
                  <span style={{ color: C.text }}>{savedExam.mainTitle || <span style={{ color: C.muted, fontStyle: "italic" }}>No title</span>} &nbsp;·&nbsp; {fmtDateRange(savedExam.mainStartDate, savedExam.mainEndDate)} &nbsp;·&nbsp; {savedExam.mainSlot || <span style={{ color: C.muted, fontStyle: "italic" }}>No time</span>}</span>
                </div>
              </div>
            </div>

            {/* Notify section */}
            <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 4 }}>
              {notifySent ? (
                <div style={{ display: "flex", alignItems: "center", gap: 12, background: C.greenLight, border: `1px solid #a8d5b8`, borderRadius: 10, padding: 14, marginBottom: 16 }}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="12" fill={C.green}/><path d="M5 13l4 4L19 7" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13, color: C.green }}>Notified!</div>
                    <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>Relevant teams have been informed.</div>
                  </div>
                </div>
              ) : (
                <div style={{ marginBottom: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, color: C.text, marginBottom: 3 }}>Notify Changes</div>
                  <div style={{ fontSize: 12, color: C.muted, marginBottom: 14 }}>
                    Send a notification for this exam to the relevant teams.
                  </div>
                  <div style={{ display: "flex", gap: 10 }}>
                    <button
                      onClick={async () => { setNotifying(true); await onNotify(savedExam.id, savedExam._notifyContent); setNotifying(false); setNotifySent(true); }}
                      disabled={notifying}
                      style={{ flex: 1, background: C.accent, color: "#fff", border: "none", borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 700, cursor: notifying ? "not-allowed" : "pointer", opacity: notifying ? 0.7 : 1, fontFamily: "inherit" }}
                    >{notifying ? "Sending…" : "Notify Now"}</button>
                    <button
                      onClick={() => setSavedExam(null)}
                      style={{ flex: 1, background: C.surface, color: C.text, border: `1px solid ${C.border}`, borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}
                    >Notify Later</button>
                  </div>
                </div>
              )}
              {notifySent && <Btn onClick={() => setSavedExam(null)} size="lg" style={{ width: "100%", marginTop: 4 }}>Done</Btn>}
            </div>

          </div>
        </Modal>
      )}

      {confirmNotify && (
        <Modal title="Send Notification" onClose={() => setConfirmNotify(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: C.text, marginBottom: 6 }}>{confirmNotify.type}</div>
              <div style={{ fontSize: 13, color: C.muted }}>This will send a notification to the relevant teams about this exam. Are you sure you want to proceed?</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmNotify(null)}>Cancel</Btn>
              <Btn onClick={async () => { await onNotify(confirmNotify.id, true); setConfirmNotify(null); }}>Yes, Notify</Btn>
            </div>
          </div>
        </Modal>
      )}

      {confirmCancel && (
        <Modal title={confirmCancel.action === "cancel" ? "Cancel Exam" : "Restore Exam"} onClose={() => setConfirmCancel(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: C.text, marginBottom: 6 }}>{confirmCancel.exam.type}</div>
              <div style={{ fontSize: 13, color: C.muted }}>
                {confirmCancel.action === "cancel"
                  ? "This will mark the exam as cancelled. Week and batch numbers will be recalculated excluding this exam."
                  : "This will restore the exam and include it in week and batch calculations again."}
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmCancel(null)}>Back</Btn>
              <Btn variant={confirmCancel.action === "cancel" ? "danger" : "primary"} onClick={async () => { const { exam, action } = confirmCancel; await onCancelExam(exam.id, action === "cancel"); setConfirmCancel(null); if (action === "cancel") await onAddNotification({ type: "exam_cancelled", examId: exam.id, examType: exam.type, summary: `Exam cancelled: ${exam.type}`, createdAt: new Date().toISOString(), createdBy: currentUserEmail || "", read: false }); }}>
                {confirmCancel.action === "cancel" ? "Yes, Cancel Exam" : "Yes, Restore Exam"}
              </Btn>
            </div>
          </div>
        </Modal>
      )}


      {confirmDeleteUpload && (
        <Modal title="Delete Student Data" onClose={() => setConfirmDeleteUpload(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: C.text, marginBottom: 4 }}>{confirmDeleteUpload.fileName}</div>
              <div style={{ fontSize: 13, color: C.muted }}>{confirmDeleteUpload.rows.filter(r => r._status !== "duplicate").length} students · uploaded {fmtDate(confirmDeleteUpload.uploadedAt)}</div>
              <div style={{ fontSize: 13, color: C.muted, marginTop: 8 }}>This will permanently remove this upload and all its student records. This cannot be undone.</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmDeleteUpload(null)}>Cancel</Btn>
              <Btn variant="danger" onClick={() => { const u = confirmDeleteUpload; onDeleteUpload && onDeleteUpload(u.id); setConfirmDeleteUpload(null); setDeletedUpload(u); }}>Delete Upload</Btn>
            </div>
          </div>
        </Modal>
      )}

      {deletedUpload && (
        <Modal title="" onClose={() => setDeletedUpload(null)} width={400}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div style={{ width: 48, height: 48, borderRadius: "50%", background: "#fef2f2", border: "1.5px solid #fca5a5", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" stroke="#ef4444" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </div>
              <div>
                <div style={{ fontWeight: 900, fontSize: 17, color: C.text }}>Upload Deleted</div>
                <div style={{ fontSize: 12, color: C.muted, marginTop: 3 }}>{deletedUpload.fileName}</div>
              </div>
            </div>
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 14px", display: "flex", gap: 20, fontSize: 12 }}>
              <div><span style={{ color: C.muted }}>Students removed </span><span style={{ fontWeight: 700, color: C.text }}>{deletedUpload.rows.filter(r => r._status !== "duplicate").length}</span></div>
              <div><span style={{ color: C.muted }}>Uploaded on </span><span style={{ fontWeight: 700, color: C.text }}>{fmtDate(deletedUpload.uploadedAt)}</span></div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <Btn onClick={() => setDeletedUpload(null)}>Done</Btn>
            </div>
          </div>
        </Modal>
      )}

      {uploadedResult && (
        <Modal title="" onClose={() => setUploadedResult(null)} width={400}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {uploadedResult.missing ? (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.redLight, border: `2px solid #f0c0c8`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M12 8v5M12 16.5v.5" stroke={C.red} strokeWidth="2.5" strokeLinecap="round"/><circle cx="12" cy="12" r="9" stroke={C.red} strokeWidth="2"/></svg>
                  </div>
                  <div>
                    <div style={{ fontWeight: 900, fontSize: 17, color: C.text }}>Upload Rejected</div>
                    <div style={{ fontSize: 12, color: C.muted, marginTop: 3 }}>{uploadedResult.fileName}</div>
                  </div>
                </div>
                <div style={{ background: C.redLight, border: `1px solid #f0c0c8`, borderRadius: 8, padding: "12px 16px", fontSize: 13, color: C.text }}>
                  Missing required column{uploadedResult.missing.length > 1 ? "s" : ""}: <b>{uploadedResult.missing.join(", ")}</b>.
                  <div style={{ marginTop: 6, color: C.muted, fontSize: 12 }}>Download the Template and match its headers, then re-upload.</div>
                </div>
              </>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.greenLight, border: `2px solid #a8d5b8`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke={C.green} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>
                  <div>
                    <div style={{ fontWeight: 900, fontSize: 17, color: C.text }}>Upload Successful</div>
                    <div style={{ fontSize: 12, color: C.muted, marginTop: 3 }}>{uploadedResult.fileName}</div>
                  </div>
                </div>
                <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 16px", display: "flex", gap: 28, fontSize: 13 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <span style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Students added</span>
                    <span style={{ fontWeight: 800, fontSize: 20, color: C.green }}>{uploadedResult.cleanCount}</span>
                  </div>
                  {uploadedResult.dupCount > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Duplicates skipped</span>
                      <span style={{ fontWeight: 800, fontSize: 20, color: C.red }}>{uploadedResult.dupCount}</span>
                    </div>
                  )}
                </div>
                {uploadedResult.unknownLocationCount > 0 && (
                  <div style={{ background: "#fef3c7", border: "1px solid #fcd34d", borderRadius: 8, padding: "12px 16px", fontSize: 12, color: "#92400e" }}>
                    ⚠ {uploadedResult.unknownLocationCount} student{uploadedResult.unknownLocationCount > 1 ? "s" : ""} listed a Location not in this exam's declared locations: <b>{uploadedResult.unknownLocations.join(", ")}</b>.
                    <div style={{ marginTop: 4 }}>Students were still added — add these locations to the exam or fix the CSV and re-upload.</div>
                  </div>
                )}
              </>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <Btn onClick={() => setUploadedResult(null)}>Done</Btn>
            </div>
          </div>
        </Modal>
      )}

      {expenseModalExam && (
        <ExpenseFormModal
          exam={expenseModalExam}
          expenseDoc={(expenses || []).find(e => e.id === expenseModalExam.id)}
          onSave={(categories, status) => onSaveExpense(expenseModalExam.id, categories, status)}
          onClose={() => setExpenseModalExam(null)}
          canWrite={can(role, "expenses.write")}
        />
      )}

      {confirmDelete && (
        <Modal title="Delete Exam" onClose={() => setConfirmDelete(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: C.text, marginBottom: 6 }}>{confirmDelete.type}</div>
              <div style={{ fontSize: 13, color: C.muted }}>This will permanently delete the exam and cannot be undone.</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Btn>
              <Btn variant="danger" onClick={async () => { const exam = confirmDelete; await onDeleteExam(exam.id); setConfirmDelete(null); setDeletedExam(exam); await onAddNotification({ type: "exam_deleted", examId: exam.id, examType: exam.type, summary: `Exam deleted: ${exam.type}`, createdAt: new Date().toISOString(), createdBy: currentUserEmail || "", read: false }); }}>Delete Exam</Btn>
            </div>
          </div>
        </Modal>
      )}

      {deletedExam && (
        <Modal title="" onClose={() => setDeletedExam(null)} width={480}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div style={{ width: 48, height: 48, borderRadius: "50%", background: "#fef2f2", border: "1.5px solid #fca5a5", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" stroke="#ef4444" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </div>
              <div>
                <div style={{ fontWeight: 900, fontSize: 18, color: C.text }}>Exam Deleted</div>
                <div style={{ fontSize: 13, color: C.muted, marginTop: 2 }}>{deletedExam.type}</div>
              </div>
            </div>

            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 10 }}>Deleted Exam Details</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {deletedExam.requireMock !== false && (
                  <div style={{ display: "flex", gap: 10, fontSize: 12 }}>
                    <span style={{ color: C.muted, fontWeight: 700, minWidth: 52, fontSize: 11 }}>Mock</span>
                    <span style={{ color: C.text }}>{deletedExam.mockTitle || <span style={{ color: C.muted, fontStyle: "italic" }}>No title</span>} &nbsp;·&nbsp; {fmtDateRange(deletedExam.mockStartDate, deletedExam.mockEndDate)} &nbsp;·&nbsp; {deletedExam.mockSlot || <span style={{ color: C.muted, fontStyle: "italic" }}>No time</span>}</span>
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, fontSize: 12 }}>
                  <span style={{ color: C.muted, fontWeight: 700, minWidth: 52, fontSize: 11 }}>Main</span>
                  <span style={{ color: C.text }}>{deletedExam.mainTitle || <span style={{ color: C.muted, fontStyle: "italic" }}>No title</span>} &nbsp;·&nbsp; {fmtDateRange(deletedExam.mainStartDate, deletedExam.mainEndDate)} &nbsp;·&nbsp; {deletedExam.mainSlot || <span style={{ color: C.muted, fontStyle: "italic" }}>No time</span>}</span>
                </div>
              </div>
            </div>

            {/* Ops notification — auto-fired on delete */}
            <div style={{ display: "flex", alignItems: "center", gap: 10, background: C.greenLight, border: `1px solid #a8d5b8`, borderRadius: 8, padding: "10px 14px" }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="12" fill={C.green}/><path d="M5 13l4 4L19 7" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              <span style={{ fontSize: 12, fontWeight: 600, color: C.green }}>Ops team notified of this deletion</span>
            </div>

            <div style={{ display: "flex", gap: 10 }}>
              <button
                onClick={async () => { await onUndoDelete(deletedExam); setDeletedExam(null); }}
                style={{ flex: 1, background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 700, cursor: "pointer", color: C.text, fontFamily: "inherit" }}
              >Undo Delete</button>
              <button
                onClick={() => setDeletedExam(null)}
                style={{ flex: 1, background: C.accent, border: "none", borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 700, cursor: "pointer", color: "#fff", fontFamily: "inherit" }}
              >Done</button>
            </div>
          </div>
        </Modal>
      )}

      {studentViewModal && (() => {
        const svmUploads = uploads ? uploads.filter(u => u.examId === studentViewModal.id) : [];
        const allHeaders = [...new Set(svmUploads.flatMap(u => u.headers))];
        const allRows = svmUploads.flatMap(u => u.rows);
        const clean = allRows.filter(r => r._status !== "duplicate");
        const dupes = allRows.filter(r => r._status === "duplicate");
        const tabRows = studentViewTab === "all" ? allRows : studentViewTab === "clean" ? clean : dupes;
        const searchTerm = studentViewSearch.trim().toLowerCase();
        const shown = searchTerm ? tabRows.filter(r => String(r.UID || r.uid || "").toLowerCase().includes(searchTerm)) : tabRows;
        const PAGE_SIZE = 20;
        const totalPages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
        const pageRows = shown.slice((studentViewPage - 1) * PAGE_SIZE, studentViewPage * PAGE_SIZE);
        const svmThS = { padding: "10px 14px", textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap", background: C.surfaceAlt };
        const svmTdS = { padding: "9px 14px", fontSize: 12, color: C.text, borderBottom: `1px solid ${C.border}` };
        const exportCSV = () => {
          const exportRows = tabRows;
          const csvLines = [
            ["#", ...allHeaders, "Status"].join(","),
            ...exportRows.map((row, i) => [
              i + 1,
              ...allHeaders.map(h => { const v = String(row[h] || ""); return v.includes(",") || v.includes('"') || v.includes("\n") ? `"${v.replace(/"/g, '""')}"` : v; }),
              row._status
            ].join(","))
          ];
          const blob = new Blob([csvLines.join("\n")], { type: "text/csv" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `${studentViewModal.type}_${studentViewTab}_students.csv`.replace(/\s+/g, "_");
          a.click();
          URL.revokeObjectURL(url);
        };
        return (
          <Modal title={`Student Data — ${studentViewModal.type}`} onClose={() => setStudentViewModal(null)} width={1000}>
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <div style={{ display: "flex", gap: 16, fontSize: 12, color: C.muted }}>
                  <span><b style={{ color: C.green }}>{clean.length}</b> students</span>
                  {dupes.length > 0 && <span><b style={{ color: C.red }}>{dupes.length}</b> duplicates</span>}
                  {svmUploads.length > 0 && <span>{svmUploads.length} upload{svmUploads.length !== 1 ? "s" : ""}</span>}
                </div>
                <button onClick={exportCSV} disabled={tabRows.length === 0} style={{ display: "flex", alignItems: "center", gap: 6, background: tabRows.length === 0 ? C.surfaceAlt : C.surface, border: `1.5px solid ${tabRows.length === 0 ? C.border : C.accent}`, borderRadius: 7, padding: "6px 14px", fontSize: 12, fontWeight: 700, cursor: tabRows.length === 0 ? "not-allowed" : "pointer", color: tabRows.length === 0 ? C.muted : C.accent, fontFamily: "inherit" }}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  Export CSV
                </button>
              </div>
              <div style={{ display: "flex", gap: 0, borderBottom: `2px solid ${C.border}` }}>
                {[["all", "All", allRows.length], ["clean", "Clean", clean.length], ["duplicates", "Duplicates", dupes.length]].map(([key, label, count]) => (
                  <button key={key} onClick={() => { setStudentViewTab(key); setStudentViewPage(1); }} style={{
                    background: "none", border: "none",
                    borderBottom: `2px solid ${studentViewTab === key ? C.accent : "transparent"}`,
                    marginBottom: -2, padding: "8px 16px", fontSize: 13, fontWeight: studentViewTab === key ? 700 : 400,
                    cursor: "pointer", color: studentViewTab === key ? C.accent : C.muted,
                    fontFamily: "inherit", display: "flex", alignItems: "center", gap: 6
                  }}>
                    {label}
                    <span style={{ background: studentViewTab === key ? C.accent : C.border, color: studentViewTab === key ? "#fff" : C.muted, borderRadius: 10, padding: "1px 7px", fontSize: 10, fontWeight: 700 }}>{count}</span>
                  </button>
                ))}
              </div>
              <div style={{ position: "relative" }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={studentViewSearch ? C.accent : C.muted} strokeWidth="2.2" style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }}><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                <input
                  type="text"
                  placeholder="Search by UID…"
                  value={studentViewSearch}
                  onChange={e => { setStudentViewSearch(e.target.value); setStudentViewPage(1); }}
                  style={{ width: "100%", boxSizing: "border-box", paddingLeft: 32, paddingRight: studentViewSearch ? 32 : 12, paddingTop: 8, paddingBottom: 8, fontSize: 13, border: `1.5px solid ${studentViewSearch ? C.accent : C.border}`, borderRadius: 8, outline: "none", fontFamily: "inherit", color: C.text, background: studentViewSearch ? "#eff6ff" : C.surface }}
                />
                {studentViewSearch && (
                  <button onClick={() => { setStudentViewSearch(""); setStudentViewPage(1); }} style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 16, lineHeight: 1, padding: 0 }}>×</button>
                )}
              </div>
              {shown.length === 0 ? (
                <div style={{ textAlign: "center", color: C.muted, fontSize: 13, padding: "32px 0" }}>{searchTerm ? `No students found matching "${studentViewSearch}".` : "No records in this view."}</div>
              ) : (
                <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th style={svmThS}>#</th>
                        {allHeaders.map(h => <th key={h} style={svmThS}>{h}</th>)}
                        <th style={svmThS}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((row, i) => (
                        <tr key={i} style={{ background: row._status === "duplicate" ? C.redLight : i % 2 === 0 ? "#fff" : C.surfaceAlt }}>
                          <td style={{ ...svmTdS, color: C.muted }}>{(studentViewPage - 1) * PAGE_SIZE + i + 1}</td>
                          {allHeaders.map(h => <td key={h} style={svmTdS}>{row[h] || "—"}</td>)}
                          <td style={svmTdS}><Badge color={row._status === "duplicate" ? "red" : "green"}>{row._status}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {totalPages > 1 && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, color: C.muted }}>
                  <span>{(studentViewPage - 1) * PAGE_SIZE + 1}–{Math.min(studentViewPage * PAGE_SIZE, shown.length)} of {shown.length}</span>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    <button onClick={() => setStudentViewPage(p => Math.max(1, p - 1))} disabled={studentViewPage === 1}
                      style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 700, cursor: studentViewPage === 1 ? "not-allowed" : "pointer", color: studentViewPage === 1 ? C.muted : C.text, fontFamily: "inherit" }}>
                      ← Prev
                    </button>
                    {Array.from({ length: totalPages }, (_, idx) => idx + 1).filter(p => p === 1 || p === totalPages || Math.abs(p - studentViewPage) <= 1).map((p, idx, arr) => (
                      <Fragment key={p}>
                        {idx > 0 && arr[idx - 1] !== p - 1 && <span style={{ padding: "0 4px" }}>…</span>}
                        <button onClick={() => setStudentViewPage(p)} style={{
                          background: p === studentViewPage ? C.accent : C.surfaceAlt,
                          color: p === studentViewPage ? "#fff" : C.text,
                          border: `1px solid ${p === studentViewPage ? C.accent : C.border}`,
                          borderRadius: 6, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", minWidth: 32
                        }}>{p}</button>
                      </Fragment>
                    ))}
                    <button onClick={() => setStudentViewPage(p => Math.min(totalPages, p + 1))} disabled={studentViewPage === totalPages}
                      style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 700, cursor: studentViewPage === totalPages ? "not-allowed" : "pointer", color: studentViewPage === totalPages ? C.muted : C.text, fontFamily: "inherit" }}>
                      Next →
                    </button>
                  </div>
                </div>
              )}
            </div>
          </Modal>
        );
      })()}

      {showModal && (
        <Modal title={editing ? "Edit Exam" : "Add New Exam"} onClose={() => setShowModal(false)} width={660}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>

            {/* Exam Category */}
            <ExamTitleField value={form.type} onChange={v => setForm({ ...form, type: v, program: deriveProgramForType(v) })} existingCategories={allExamTypes} />

            <Divider />

            {/* Dates + Times — stacked per assessment */}
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>

              {/* Mock Assessment */}
              <div style={{ background: C.surfaceAlt, borderRadius: 10, border: `1px solid ${C.border}` }}>
                {/* Mock header with toggle */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", borderBottom: form.requireMock ? `1px solid ${C.border}` : "none" }}>
                  <span style={{ fontSize: 11, fontWeight: 800, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>🧪 Mock Assessment</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 11, color: form.requireMock ? C.accent : C.muted, fontWeight: 600 }}>
                      {form.requireMock ? "Required" : "Not Required"}
                    </span>
                    <div
                      onClick={() => setForm({ ...form, requireMock: !form.requireMock })}
                      style={{ width: 40, height: 22, borderRadius: 11, background: form.requireMock ? C.accent : "#d0d0d0", cursor: "pointer", position: "relative", transition: "background 0.2s", flexShrink: 0 }}
                    >
                      <div style={{ position: "absolute", top: 3, left: form.requireMock ? 21 : 3, width: 16, height: 16, borderRadius: "50%", background: "#fff", transition: "left 0.2s", boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }} />
                    </div>
                  </div>
                </div>
                {/* Mock fields — hidden when not required */}
                {form.requireMock && (
                  <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
                    <Field label="Mock Assessment Title" value={form.mockTitle} onChange={v => setForm({ ...form, mockTitle: v })} placeholder="e.g. Mock Test – Round 1" />
                    <AssessmentDateTimeField
                      startDate={form.mockStartDate}
                      endDate={form.mockEndDate}
                      slot={form.mockSlot}
                      onStartDate={v => setForm({ ...form, mockStartDate: v })}
                      onEndDate={v => setForm({ ...form, mockEndDate: v })}
                      onSlot={v => setForm({ ...form, mockSlot: v })}
                    />
                  </div>
                )}
              </div>

              {/* Main Assessment */}
              <div style={{ background: C.surfaceAlt, borderRadius: 10, border: `1px solid ${C.border}` }}>
                <div style={{ padding: "14px 16px", borderBottom: `1px solid ${C.border}` }}>
                  <span style={{ fontSize: 11, fontWeight: 800, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>🚀 Main Assessment</span>
                </div>
                <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
                  <Field label="Main Assessment Title" value={form.mainTitle} onChange={v => setForm({ ...form, mainTitle: v })} placeholder="e.g. Final Assessment – Batch 1" />
                  <AssessmentDateTimeField
                    startDate={form.mainStartDate}
                    endDate={form.mainEndDate}
                    slot={form.mainSlot}
                    onStartDate={v => setForm({ ...form, mainStartDate: v })}
                    onEndDate={v => setForm({ ...form, mainEndDate: v })}
                    onSlot={v => setForm({ ...form, mainSlot: v })}
                  />
                </div>
              </div>

            </div>

            {/* Week + Batch preview — skipped for types in NO_BATCH_WEEK_TYPES (e.g. Competency
                Offline), which are identified by Drive Date instead. */}
            {formUsesBW && (form.mockStartDate || form.mainStartDate) && form.type && (
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                {form.mockStartDate && <div style={{ background: C.accentLight, borderRadius: 8, padding: "8px 14px", display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.8 }}>MOCK WEEK</span>
                  <span style={{ fontWeight: 800, color: C.accent }}>W{getWeek(form.mainStartDate, previewAllExams)}</span>
                </div>}
                {form.mainStartDate && <div style={{ background: C.accentLight, borderRadius: 8, padding: "8px 14px", display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.8 }}>MAIN WEEK</span>
                  <span style={{ fontWeight: 800, color: C.accent }}>W{getWeek(form.mainStartDate, previewAllExams)}</span>
                </div>}
                {form.mainStartDate && <div style={{ background: C.blueLight, borderRadius: 8, padding: "8px 14px", display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.8 }}>BATCH</span>
                  <span style={{ fontWeight: 800, color: C.blue }}>B{getBatch(previewExam, previewAllExams)}</span>
                  <span style={{ fontSize: 10, color: C.muted }}>(auto by date order in week)</span>
                </div>}
              </div>
            )}

            {/* Locations (needsLocations) — a single drive can span multiple venues, with the
                per-student Location column in the CSV saying which venue each student goes to.
                Cycle Number (needsCycle, further below) is a separate, narrower list — Competency
                Offline needs Locations but has no Cycle. */}
            {needsLocations && (() => {
              const addLocation = () => {
                const v = locationInput.trim();
                if (!v || (form.locations || []).includes(v)) { setLocationInput(""); return; }
                setForm({ ...form, locations: [...(form.locations || []), v] });
                setLocationInput("");
              };
              const removeLocation = (loc) => setForm({ ...form, locations: (form.locations || []).filter(l => l !== loc) });
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Exam Locations</label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      value={locationInput}
                      onChange={e => setLocationInput(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addLocation(); } }}
                      placeholder="e.g. IIT Hyderabad"
                      style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "9px 12px", fontSize: 13, color: C.text, fontFamily: "inherit", outline: "none" }}
                    />
                    <Btn variant="secondary" size="md" onClick={addLocation}>+ Add</Btn>
                  </div>
                  {(form.locations || []).length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                      {form.locations.map(loc => (
                        <span key={loc} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.accentLight, border: `1px solid ${C.border}`, borderRadius: 999, padding: "4px 6px 4px 12px", fontSize: 12, fontWeight: 600, color: C.text }}>
                          {loc}
                          <button onClick={() => removeLocation(loc)} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, lineHeight: 1, padding: "0 4px" }}>×</button>
                        </span>
                      ))}
                    </div>
                  )}
                  <span style={{ fontSize: 11, color: C.muted }}>All venues for this drive/cycle. Which venue each student attends is set per-student via the Location column in the student CSV.</span>
                </div>
              );
            })()}
            {needsCycle && (
              <Field label="Cycle Number" value={form.cycle} onChange={v => setForm({ ...form, cycle: v })} placeholder="e.g. 9" />
            )}
            {formType && (
              // An exam saved before its domain was removed from the list still shows that domain as an option.
              <Field label="Domain" value={form.domain} onChange={v => setForm({ ...form, domain: v })}
                options={form.domain && !formDomains.includes(form.domain) ? [...formDomains, form.domain] : formDomains}
                hint={formDomains.length ? "Missing a domain? Add it via Manage Domains in this exam's tab." : "No domains for this tab yet. Add them via Manage Domains in this exam's tab."} />
            )}

            <Divider />

            {/* Student Data */}
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 10 }}>Student Data</div>
              {editing ? (
                <>
                  {uploads && uploads.filter(u => u.examId === editing).length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                      {uploads.filter(u => u.examId === editing).map(u => {
                        const uClean = u.rows.filter(r => r._status !== "duplicate").length;
                        return (
                          <div key={u.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 6, padding: "3px 8px 3px 10px", fontSize: 11, color: C.muted }}>
                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                            <span>{u.fileName}</span>
                            <span style={{ color: C.green, fontWeight: 700 }}>{uClean} students</span>
                            <button onClick={() => setConfirmDeleteUpload(u)} style={{ background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: 4, cursor: "pointer", color: "#dc2626", display: "flex", alignItems: "center", padding: "2px 5px", marginLeft: 2 }} title="Delete this upload">
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <input type="file" accept=".csv" ref={modalFileRef} style={{ display: "none" }}
                    onChange={e => { const f = e.target.files[0]; e.target.value = ""; handleUploadFile(editing, f, uploads, onAddUpload, isOffline, form.locations || []).then(r => r && setUploadedResult(r)); }} />
                  <div style={{ display: "flex", gap: 8 }}>
                    <Btn variant="secondary" size="sm" onClick={() => modalFileRef.current?.click()}>Upload CSV</Btn>
                    <Btn variant="secondary" size="sm">Source from Database</Btn>
                    <button onClick={() => downloadStudentTemplate(isOffline)} title="Download CSV template" style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 10px", fontSize: 11, fontWeight: 600, color: C.muted, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      Template
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {pendingStudentFile ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 6, padding: "4px 10px", fontSize: 11, color: C.muted, marginBottom: 8 }}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                      <span>{pendingStudentFile.name}</span>
                      <button onClick={() => setPendingStudentFile(null)} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, lineHeight: 1, padding: "0 2px" }}>×</button>
                    </div>
                  ) : null}
                  <input type="file" accept=".csv" ref={modalFileRef} style={{ display: "none" }}
                    onChange={e => {
                      const f = e.target.files[0];
                      e.target.value = "";
                      if (!f) return;
                      const reader = new FileReader();
                      reader.onload = (ev) => {
                        const { headers } = parseCSV(ev.target.result);
                        const missing = missingStudentColumns(headers, isOffline);
                        if (missing.length) { setUploadedResult({ fileName: f.name, missing }); return; }
                        setPendingStudentFile(f);
                      };
                      reader.readAsText(f);
                    }} />
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Btn variant="secondary" size="sm" onClick={() => modalFileRef.current?.click()}>Upload CSV</Btn>
                    <Btn variant="secondary" size="sm">Source from Database</Btn>
                    <button onClick={() => downloadStudentTemplate(isOffline)} title="Download CSV template" style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 10px", fontSize: 11, fontWeight: 600, color: C.muted, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      Template
                    </button>
                    {pendingStudentFile && <span style={{ fontSize: 11, color: C.muted }}>Will upload after exam is saved</span>}
                  </div>
                </>
              )}
            </div>

            <Divider />
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setShowModal(false)}>Cancel</Btn>
              <Btn onClick={save} disabled={!form.type || !form.mainStartDate}>Save Exam</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Page: Student Data ───────────────────────────────────────────────────────

function StudentDataPage({ exams, uploads, onAddUpload, onDeleteUpload }) {
  const [expanded, setExpanded] = useState({});
  const [tabs, setTabs] = useState({});
  const fileRefs = useRef({});
  const [programTab, setProgramTab] = useState("online");
  const PROGRAMS = [
    { id: "online",  label: "Online" },
    { id: "offline", label: "Offline" },
  ];

  const [filterStatus, setFilterStatus] = useState("all");
  const [filterCategory, setFilterCategory] = useState("");
  const [filterDateStart, setFilterDateStart] = useState("");
  const [filterDateEnd, setFilterDateEnd] = useState("");
  const [sortOrder, setSortOrder] = useState("desc");
  const [confirmDeleteData, setConfirmDeleteData] = useState(null);

  const toggle = (id) => setExpanded(p => ({ ...p, [id]: !p[id] }));
  const getTab = (id) => tabs[id] || "all";
  const setTab = (id, t) => setTabs(p => ({ ...p, [id]: t }));

  const handleUpload = (examId, file) => {
    handleUploadFile(examId, file, uploads, onAddUpload).then(() => {
      setExpanded(p => ({ ...p, [examId]: true }));
    });
  };

  const thS = { padding: "10px 14px", textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap", background: C.surfaceAlt };
  const tdS = { padding: "9px 14px", fontSize: 12, color: C.text };

  const totalStudents = uploads.reduce((a, u) => a + u.rows.filter(r => r._status !== "duplicate").length, 0);
  const totalDupes = uploads.reduce((a, u) => a + u.rows.filter(r => r._status === "duplicate").length, 0);

  const programExams = exams.filter(e => getExamProgramHead(e) === programTab);
  const examCategories = [...new Set(programExams.map(e => e.type).filter(Boolean))];
  const hasFilters = filterStatus !== "all" || filterCategory || filterDateStart || filterDateEnd;
  const clearSdFilters = () => { setFilterStatus("all"); setFilterCategory(""); setFilterDateStart(""); setFilterDateEnd(""); };

  const filteredExams = programExams.filter(e => {
    if (filterStatus !== "all" && getExamStatus(e) !== filterStatus) return false;
    if (filterCategory && e.type !== filterCategory) return false;
    if (filterDateStart && !(e.mainStartDate && e.mainStartDate >= filterDateStart)) return false;
    if (filterDateEnd && !(e.mainStartDate && e.mainStartDate <= filterDateEnd)) return false;
    return true;
  }).sort((a, b) => {
    const da = a.mainStartDate || "", db2 = b.mainStartDate || "";
    return sortOrder === "asc" ? da.localeCompare(db2) : db2.localeCompare(da);
  });

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Student Data</h1>
          <p style={{ color: C.muted, fontSize: 13, marginTop: 4 }}>Storehouse of all student data. Upload CSVs per exam — all columns are preserved, duplicates auto-flagged.</p>
        </div>
        <button onClick={downloadStudentTemplate} title="Download CSV template" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
          Template
        </button>
      </div>

      {/* Program tabs */}
      <div style={{ display: "flex", gap: 2, marginBottom: 24, borderBottom: `2px solid ${C.border}` }}>
        {PROGRAMS.map(p => (
          <button key={p.id} onClick={() => setProgramTab(p.id)} style={{
            background: "none", border: "none", borderBottom: `2px solid ${programTab === p.id ? C.accent : "transparent"}`,
            marginBottom: -2, padding: "8px 20px", fontSize: 13, fontWeight: 700, cursor: "pointer",
            color: programTab === p.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s",
          }}>{p.label}</button>
        ))}
      </div>

      {/* Status tabs */}
          <div style={{ display: "flex", gap: 4, marginBottom: 14, background: C.surfaceAlt, borderRadius: 8, padding: 4, width: "fit-content", border: `1px solid ${C.border}` }}>
            {["all", "upcoming", "completed", "cancelled"].map(f => (
              <button key={f} onClick={() => setFilterStatus(f)} style={{
                background: filterStatus === f ? C.surface : "transparent", border: "none",
                borderRadius: 6, padding: "6px 16px", fontSize: 12, fontWeight: 700, cursor: "pointer",
                color: filterStatus === f ? C.text : C.muted, textTransform: "capitalize", fontFamily: "inherit",
                boxShadow: filterStatus === f ? "0 1px 3px rgba(0,0,0,0.08)" : "none"
              }}>{f}</button>
            ))}
          </div>

          {/* Filter bar */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 20, flexWrap: "wrap", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: "12px 16px" }}>
            <select value={filterCategory} onChange={e => setFilterCategory(e.target.value)} style={{ background: filterCategory ? "#eff6ff" : C.surface, border: `1.5px solid ${filterCategory ? "#3b82f6" : C.border}`, borderRadius: 7, padding: "7px 12px", fontSize: 13, color: filterCategory ? "#1d4ed8" : C.muted, fontFamily: "inherit", outline: "none", cursor: "pointer", minWidth: 210, fontWeight: filterCategory ? 700 : 400 }}>
              <option value="">All Exam Categories</option>
              {examCategories.map(cat => <option key={cat} value={cat}>{cat}</option>)}
            </select>

            <div style={{ width: 1, height: 28, background: C.border }} />

            {(() => {
              const dateActive = filterDateStart || filterDateEnd;
              const activeInputStyle = { background: "#eff6ff", border: "1.5px solid #3b82f6", borderRadius: 7, padding: "7px 10px", fontSize: 13, color: "#1d4ed8", fontFamily: "inherit", outline: "none", fontWeight: 700 };
              const inactiveInputStyle = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "7px 10px", fontSize: 13, color: C.muted, fontFamily: "inherit", outline: "none" };
              return (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", borderRadius: 8, background: dateActive ? "#eff6ff" : "transparent", border: `1.5px solid ${dateActive ? "#3b82f6" : "transparent"}` }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: dateActive ? "#1d4ed8" : C.muted, whiteSpace: "nowrap" }}>DATE</span>
                  <input type="date" value={filterDateStart} onChange={e => setFilterDateStart(e.target.value)} style={filterDateStart ? activeInputStyle : inactiveInputStyle} />
                  <span style={{ color: dateActive ? "#1d4ed8" : C.muted, fontSize: 13 }}>–</span>
                  <input type="date" value={filterDateEnd} onChange={e => setFilterDateEnd(e.target.value)} style={filterDateEnd ? activeInputStyle : inactiveInputStyle} />
                </div>
              );
            })()}

            <div style={{ width: 1, height: 28, background: C.border }} />

            {/* Sort order */}
            <div style={{ display: "flex", background: C.surfaceAlt, borderRadius: 7, border: `1px solid ${C.border}`, overflow: "hidden" }}>
              {[["desc", "Newest First"], ["asc", "Oldest First"]].map(([val, label]) => (
                <button key={val} onClick={() => setSortOrder(val)} style={{
                  background: sortOrder === val ? C.accent : "transparent",
                  color: sortOrder === val ? "#fff" : C.muted,
                  border: "none", padding: "7px 14px", fontSize: 12, fontWeight: 700,
                  cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap"
                }}>{label}</button>
              ))}
            </div>

            {hasFilters && (
              <button onClick={clearSdFilters} style={{ background: "none", border: "none", color: C.red, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", marginLeft: "auto", whiteSpace: "nowrap" }}>✕ Clear Filters</button>
            )}
          </div>

          {programExams.length === 0 ? (
            <EmptyState icon="📋" title="No exams found" sub="Add exams in Exam Details first, then upload student data here." />
          ) : filteredExams.length === 0 ? (
            <EmptyState icon="🔍" title="No exams match filters" sub="Try clearing filters to see all exams." />
          ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {filteredExams.map(exam => {
            const examUploads = uploads.filter(u => u.examId === exam.id);
            const allHeaders = [...new Set(examUploads.flatMap(u => u.headers))];
            const allRows = examUploads.flatMap(u => u.rows);
            const clean = allRows.filter(r => r._status !== "duplicate");
            const dupes = allRows.filter(r => r._status === "duplicate");
            const isOpen = expanded[exam.id];
            const curTab = getTab(exam.id);
            const shown = curTab === "all" ? allRows : curTab === "clean" ? clean : dupes;
            const week = getWeek(exam.mainStartDate, exams);
            const batch = getBatch(exam, exams);
            const isCancelled = getExamStatus(exam) === "cancelled";

            return (
              <Card key={exam.id}>
                {/* Row: exam info + actions */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 4, flexWrap: "wrap" }}>
                      <Badge color={getExamStatus(exam) === "completed" ? "green" : getExamStatus(exam) === "cancelled" ? "red" : "blue"}>{getExamStatus(exam)}</Badge>
                      {!isCancelled && week && <Badge color="orange">W{week}</Badge>}
                      {!isCancelled && <Badge color="blue">B{batch}</Badge>}
                      {exam.cycle && <Badge color="yellow">Cycle {exam.cycle}</Badge>}
                      <span style={{ fontWeight: 800, fontSize: 15, color: C.text }}>{exam.type}</span>
                    </div>
                    <div style={{ color: C.muted, fontSize: 12 }}>
                      Main: {fmtDateRange(exam.mainStartDate, exam.mainEndDate)}
                      {allRows.length > 0 && <>
                        <span style={{ margin: "0 6px" }}>·</span>
                        <span style={{ color: C.green, fontWeight: 700 }}>{clean.length} students</span>
                        {dupes.length > 0 && <span style={{ color: C.red, fontWeight: 700 }}> · {dupes.length} duplicates</span>}
                      </>}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                    <input type="file" accept=".csv" ref={el => fileRefs.current[exam.id] = el} style={{ display: "none" }}
                      onChange={e => { handleUpload(exam.id, e.target.files[0]); e.target.value = ""; }} />
                    <Btn variant="primary" size="sm" icon="⬆" onClick={() => fileRefs.current[exam.id]?.click()}>Upload CSV</Btn>
                    <Btn variant="secondary" size="sm" icon={<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>}>Source from Database</Btn>
                    {allRows.length > 0 && (
                      <>
                        <Btn variant="secondary" size="sm" onClick={() => toggle(exam.id)}>
                          {isOpen ? "▲ Collapse" : "▼ View"}
                        </Btn>
                        <button onClick={() => setConfirmDeleteData(exam)} title="Delete all student data for this exam" style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 8px", cursor: "pointer", color: C.red, display: "flex", alignItems: "center" }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Upload chips */}
                {examUploads.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                    {examUploads.map(u => (
                      <div key={u.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 6, padding: "3px 8px 3px 10px", fontSize: 11, color: C.muted }}>
                        📄 {u.fileName} · {u.rows.length} rows · {fmtDate(u.uploadedAt)}
                        <button onClick={() => onDeleteUpload(u.id)} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, lineHeight: 1, padding: "0 2px" }}>×</button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Collapsible table */}
                {isOpen && (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ display: "flex", gap: 4, marginBottom: 12, borderBottom: `2px solid ${C.border}` }}>
                      {["all", "clean", "duplicates"].map(t => (
                        <button key={t} onClick={() => setTab(exam.id, t)} style={{
                          background: "none", border: "none",
                          borderBottom: curTab === t ? `2px solid ${C.accent}` : "2px solid transparent",
                          padding: "6px 14px", fontSize: 12, fontWeight: curTab === t ? 700 : 400,
                          cursor: "pointer", color: curTab === t ? C.accent : C.muted,
                          fontFamily: "inherit", marginBottom: -2, textTransform: "capitalize"
                        }}>
                          {t}
                          {t === "duplicates" && dupes.length > 0 && (
                            <span style={{ background: C.red, color: "#fff", borderRadius: 10, padding: "1px 6px", fontSize: 10, marginLeft: 4 }}>{dupes.length}</span>
                          )}
                        </button>
                      ))}
                      <span style={{ marginLeft: "auto", fontSize: 11, color: C.muted, alignSelf: "center" }}>{shown.length} record{shown.length !== 1 ? "s" : ""}</span>
                    </div>

                    {shown.length === 0 ? (
                      <EmptyState icon="✅" title="No records" sub="No students in this view." />
                    ) : (
                      <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                          <thead>
                            <tr>
                              <th style={thS}>#</th>
                              {allHeaders.map(h => <th key={h} style={thS}>{h}</th>)}
                              <th style={thS}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {shown.map((row, i) => (
                              <tr key={i} style={{ background: row._status === "duplicate" ? C.redLight : i % 2 === 0 ? "#fff" : C.surfaceAlt }}>
                                <td style={{ ...tdS, color: C.muted, borderBottom: `1px solid ${C.border}` }}>{i + 1}</td>
                                {allHeaders.map(h => (
                                  <td key={h} style={{ ...tdS, borderBottom: `1px solid ${C.border}` }}>{row[h] || "—"}</td>
                                ))}
                                <td style={{ ...tdS, borderBottom: `1px solid ${C.border}` }}>
                                  <Badge color={row._status === "duplicate" ? "red" : "green"}>{row._status}</Badge>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
          )}

      {confirmDeleteData && (
        <Modal title="Delete Student Data" onClose={() => setConfirmDeleteData(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: C.text, marginBottom: 6 }}>{confirmDeleteData.type}</div>
              <div style={{ fontSize: 13, color: C.muted }}>This will permanently delete all uploaded student data for this exam. This cannot be undone.</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmDeleteData(null)}>Cancel</Btn>
              <Btn variant="danger" onClick={async () => {
                const toDelete = uploads.filter(u => u.examId === confirmDeleteData.id);
                await Promise.all(toDelete.map(u => onDeleteUpload(u.id)));
                setConfirmDeleteData(null);
              }}>Delete All Data</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Page: Config Library ─────────────────────────────────────────────────────

function CopyLinkCell({ url, copiedUrl, onCopy }) {
  if (!url) return <span style={{ color: C.muted, fontSize: 11 }}>—</span>;
  const copied = copiedUrl === url;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%" }}>
      <a href={url} target="_blank" rel="noreferrer" title={url} style={{ color: C.blue, fontSize: 11, textDecoration: "underline", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: 1 }}>
        {url}
      </a>
      <button onClick={() => onCopy(url)} title="Copy URL" style={{ background: "none", border: "none", cursor: "pointer", color: copied ? C.green : C.muted, padding: 0, display: "inline-flex", alignItems: "center", flexShrink: 0 }}>
        {copied
          ? <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 8l3 3 7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
          : <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4"/><path d="M3 11V3h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
        }
      </button>
    </span>
  );
}

function ConfigLibraryPage({ configEntries, onSaveConfigEntry, onUpdateConfigEntry, onDeleteConfigEntry, exams, role, notifications, onAddNotification, onMarkNotifRead, onMarkAllNotifsRead, currentUserEmail }) {
  const [programTab, setProgramTab] = useState("online");
  const [showModal, setShowModal] = useState(false);
  const [editingEntry, setEditingEntry] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [copiedUrl, setCopiedUrl] = useState(null);
  const [pickedConfigLinks, setPickedConfigLinks] = useState({});
  const [showNotifs, setShowNotifs] = useState(false);
  const [modalExamLocked, setModalExamLocked] = useState(false);
  const [configPage, setConfigPage] = useState(1);
  const CONFIG_PAGE_SIZE = 10;
  const [showImportModal, setShowImportModal] = useState(false);
  const [importStatus, setImportStatus] = useState(null); // null | "importing" | { added, updated, errors }
  const [showTrackerModal, setShowTrackerModal] = useState(false);
  const [trackerStatus, setTrackerStatus] = useState(null);
  const [trackerPreview, setTrackerPreview] = useState(null); // parsed rows before import
  const notifRef = useRef(null);
  const fileInputRef = useRef(null);
  const trackerFileInputRef = useRef(null);

  const emptyPair = { assessmentLink: "", configLink: "" };
  const emptyForm = { examId: "", mock: [{ ...emptyPair }], main: [{ ...emptyPair }] };
  const [form, setForm] = useState(emptyForm);

  const PROGRAMS = [{ id: "online", label: "Online" }, { id: "offline", label: "Offline" }];
  useEffect(() => { setConfigPage(1); }, [programTab]);

  const tabExams = exams.filter(e => getExamProgramHead(e) === programTab);

  // Every exam in this tab gets a row; entry may be null if no config exists yet
  const tabRows = tabExams
    .map(exam => ({ exam, entry: (configEntries || []).find(ce => ce.examId === exam.id) || null }))
    .sort((a, b) => (b.exam.mainStartDate || "").localeCompare(a.exam.mainStartDate || ""));

  // Normalize legacy data formats to arrays
  const normPairs = (data) => {
    if (Array.isArray(data)) return data.length ? data : [{ ...emptyPair }];
    if (data?.assessmentLink !== undefined) return [{ assessmentLink: data.assessmentLink || "", configLink: data.configLink || "" }];
    const pairs = [];
    if (data?.assessmentLink1) pairs.push({ assessmentLink: data.assessmentLink1, configLink: data.configLink1 || "" });
    if (data?.assessmentLink2) pairs.push({ assessmentLink: data.assessmentLink2, configLink: data.configLink2 || "" });
    return pairs.length ? pairs : [{ ...emptyPair }];
  };

  const copyUrl = (url) => { navigator.clipboard.writeText(url).then(() => { setCopiedUrl(url); setTimeout(() => setCopiedUrl(null), 1500); }); };

  const updatePair = (kind, j, field, val) => { const pairs = form[kind].map((p, idx) => idx === j ? { ...p, [field]: val } : p); setForm({ ...form, [kind]: pairs }); };
  const addPair   = (kind) => setForm({ ...form, [kind]: [...form[kind], { ...emptyPair }] });
  const removePair = (kind, j) => { const pairs = form[kind].filter((_, idx) => idx !== j); setForm({ ...form, [kind]: pairs.length ? pairs : [{ ...emptyPair }] }); };

  useEffect(() => {
    const handler = (e) => { if (notifRef.current && !notifRef.current.contains(e.target)) setShowNotifs(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const downloadTemplate = () => {
    const allTabRows = tabExams
      .map(exam => ({ exam, entry: (configEntries || []).find(ce => ce.examId === exam.id) || null }))
      .sort((a, b) => (b.exam.mainStartDate || "").localeCompare(a.exam.mainStartDate || ""));
    const headers = ["Exam", "Date", "Week", "Batch", "Mock Assessment Link", "Mock Config Link", "Main Assessment Link", "Main Config Link"];
    const rows = allTabRows.map(({ exam, entry }) => {
      const mp = entry ? normPairs(entry.mock) : [];
      const np = entry ? normPairs(entry.main) : [];
      const week = getWeek(exam.mainStartDate, exams);
      const batch = getBatch(exam, exams);
      return [exam.type, exam.mainStartDate, week ? `W${week}` : "", batch ? `B${batch}` : "", mp[0]?.assessmentLink || "", mp[0]?.configLink || "", np[0]?.assessmentLink || "", np[0]?.configLink || ""];
    });
    const csv = [headers, ...rows].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `config-library-${programTab}-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
  };

  const importCSV = async (file) => {
    setImportStatus("importing");
    try {
      const text = await file.text();
      const [, ...dataRows] = parseCSV(text); // skip header row
      // Group by exam name+date key — multiple rows with same exam become additional pairs
      const byKey = {};
      for (const row of dataRows) {
        const [examName, examDate, , , mockAssLink, mockConfLink, mainAssLink, mainConfLink] = row;
        if (!examName || !examDate) continue;
        const key = `${examName}||${examDate}`;
        if (!byKey[key]) byKey[key] = { examName, examDate, mock: [], main: [] };
        const hasMock = mockAssLink || mockConfLink;
        const hasMain = mainAssLink || mainConfLink;
        if (hasMock) byKey[key].mock.push({ assessmentLink: mockAssLink || "", configLink: mockConfLink || "" });
        if (hasMain) byKey[key].main.push({ assessmentLink: mainAssLink || "", configLink: mainConfLink || "" });
      }
      let added = 0, updated = 0, errors = 0;
      for (const data of Object.values(byKey)) {
        const matchedExam = exams.find(e => e.type === data.examName && e.mainStartDate === data.examDate);
        if (!matchedExam) { errors++; continue; }
        const examId = matchedExam.id;
        // Content role: preserve existing assessment links they're not allowed to change
        if (!can(role, "configs.assessmentLink")) {
          const existing = (configEntries || []).find(ce => ce.examId === examId);
          const existingMock = existing ? normPairs(existing.mock) : [];
          const existingMain = existing ? normPairs(existing.main) : [];
          data.mock = data.mock.map((p, i) => ({ assessmentLink: existingMock[i]?.assessmentLink || "", configLink: p.configLink }));
          data.main = data.main.map((p, i) => ({ assessmentLink: existingMain[i]?.assessmentLink || "", configLink: p.configLink }));
        }
        if (!data.mock.length) data.mock = [{ assessmentLink: "", configLink: "" }];
        if (!data.main.length) data.main = [{ assessmentLink: "", configLink: "" }];
        try {
          const existing = (configEntries || []).find(ce => ce.examId === examId);
          if (existing) { await onUpdateConfigEntry(existing.id, { examId, mock: data.mock, main: data.main }); updated++; }
          else { await onSaveConfigEntry({ examId, mock: data.mock, main: data.main }); added++; }
        } catch { errors++; }
      }
      setImportStatus({ added, updated, errors });
    } catch {
      setImportStatus({ added: 0, updated: 0, errors: 1 });
    }
  };

  const parseTrackerFile = async (file) => {
    const text = await file.text();
    // Auto-detect delimiter: tab vs comma
    const firstLine = text.split("\n")[0];
    const tabCount   = (firstLine.match(/\t/g) || []).length;
    const commaCount = (firstLine.match(/,/g)  || []).length;
    const delim = tabCount > commaCount ? "\t" : ",";

    const parseLine = (line) => {
      if (delim === "\t") return line.split("\t").map(s => s.trim().replace(/^"|"$/g, ""));
      // comma: use full CSV parser
      const result = []; let cur = ""; let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { if (inQ && line[i+1] === '"') { cur += '"'; i++; } else inQ = !inQ; }
        else if (ch === ',' && !inQ) { result.push(cur.trim()); cur = ""; }
        else cur += ch;
      }
      result.push(cur.trim());
      return result;
    };

    const allRows = text.trim().split(/\r?\n/).map(parseLine);

    // Auto-detect header row — find the row containing "Assessment Date" or "Assessment Week"
    let headerIdx = 0;
    for (let i = 0; i < Math.min(6, allRows.length); i++) {
      if (allRows[i].some(c => c.trim() === "Assessment Date" || c.trim() === "Assessment Week")) {
        headerIdx = i; break;
      }
    }
    const headerRow = allRows[headerIdx];
    const dataRows  = allRows.slice(headerIdx + 1);
    const colIdx = {};
    headerRow.forEach((h, i) => { colIdx[h.trim().replace(/[\n\r"]/g, "")] = i; });
    const get = (row, name, fallback) => row[colIdx[name] ?? fallback]?.trim() || "";

    const DOMAIN_MAP = {
      "prelims":     "Preliminary Online Assessment",
      "dsa":         "DSA Assessment",
      "prelims+dsa": "Placement Online Assessment",
      "offline":     "Offline Placement Exam",
    };
    const MONTHS = { jan:"01",feb:"02",mar:"03",apr:"04",may:"05",jun:"06",jul:"07",aug:"08",sep:"09",oct:"10",nov:"11",dec:"12" };
    const normDate = (s) => {
      if (!s) return "";
      s = s.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      // DD/MM/YYYY or DD-MM-YYYY
      const dmy = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
      if (dmy) return `${dmy[3]}-${dmy[2].padStart(2,"0")}-${dmy[1].padStart(2,"0")}`;
      // "Dec 27, 2025 ..." or "Dec 27 2025" (with optional time after)
      const mdy = s.match(/^([A-Za-z]{3})\s+(\d{1,2}),?\s+(\d{4})/);
      if (mdy) { const m = MONTHS[mdy[1].toLowerCase()]; if (m) return `${mdy[3]}-${m}-${mdy[2].padStart(2,"0")}`; }
      // "Dec 27" (no year) → partial match marker
      const md = s.match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (md) { const m = MONTHS[md[1].toLowerCase()]; if (m) return `partial:${m}-${md[2].padStart(2,"0")}`; }
      const d = new Date(s);
      return isNaN(d) ? s : d.toISOString().split("T")[0];
    };
    const normDomain = (s) => s.toLowerCase().replace(/\s+/g, "").replace(/[^a-z+]/g, "");

    const rows = [];
    for (const row of dataRows) {
      if (row.length < 5) continue;
      const rawDate  = get(row, "Assessment Date", 2);
      const domain   = get(row, "Domain", 4);
      const mockAss  = get(row, "Mock Assessment Link", 15);
      const mockConf = get(row, "Mock Config Link", 16);
      const mainAss  = get(row, "Main Assessment Link", 22);
      const mainConf = get(row, "Main Config Link", 23);
      if (!rawDate && !domain) continue;

      // Pass full Main Assessment Start Date string — mdy regex handles "Dec 27, 2025 9:00 AM"
      const rawMainDate = get(row, "Main Assessment Start Date & Time", 20);
      const dateStr     = normDate(rawDate) || normDate(rawMainDate);
      const isPartial   = dateStr.startsWith("partial:");
      const partialMD   = isPartial ? dateStr.slice(8) : null; // "MM-DD"
      const date        = isPartial ? partialMD : dateStr;
      const mappedType  = DOMAIN_MAP[normDomain(domain)];
      const hasLinks    = !!(mockAss || mockConf || mainAss || mainConf);

      // Match by date + domain; partial dates match by "-MM-DD" suffix across any year
      const byDate = isPartial
        ? exams.filter(e => e.mainStartDate && e.mainStartDate.endsWith("-" + partialMD))
        : exams.filter(e => e.mainStartDate === date);
      const byType = mappedType ? byDate.filter(e => e.type === mappedType) : byDate;
      const matchedExam = (byType.length >= 1 ? byType[0] : null) || (byDate.length === 1 ? byDate[0] : null);

      rows.push({ rawDate, date, domain, mappedType: mappedType || "—", hasLinks, matchedExam: matchedExam || null, mockAss, mockConf, mainAss, mainConf });
    }
    return rows;
  };

  const importTracker = async (rows) => {
    setTrackerStatus("importing");
    let added = 0, updated = 0, errors = 0, skipped = 0;
    for (const r of rows) {
      if (!r.hasLinks) { skipped++; continue; }
      if (!r.matchedExam) { errors++; continue; }
      const mock = [{ assessmentLink: r.mockAss, configLink: r.mockConf }];
      const main = [{ assessmentLink: r.mainAss, configLink: r.mainConf }];
      if (!can(role, "configs.assessmentLink")) {
        const ex = (configEntries || []).find(ce => ce.examId === r.matchedExam.id);
        const exMock = ex ? normPairs(ex.mock) : [];
        const exMain = ex ? normPairs(ex.main) : [];
        mock[0].assessmentLink = exMock[0]?.assessmentLink || "";
        main[0].assessmentLink = exMain[0]?.assessmentLink || "";
      }
      try {
        const existing = (configEntries || []).find(ce => ce.examId === r.matchedExam.id);
        if (existing) { await onUpdateConfigEntry(existing.id, { examId: r.matchedExam.id, mock, main }); updated++; }
        else { await onSaveConfigEntry({ examId: r.matchedExam.id, mock, main }); added++; }
      } catch { errors++; }
    }
    setTrackerStatus({ added, updated, errors, skipped });
    setTrackerPreview(null);
  };

  const openAdd  = (examId = "") => { setForm({ ...emptyForm, examId }); setEditingEntry(null); setModalExamLocked(!!examId); setShowModal(true); };
  const openEdit = (entry) => { setForm({ examId: entry.examId, mock: normPairs(entry.mock), main: normPairs(entry.main) }); setEditingEntry(entry); setModalExamLocked(true); setShowModal(true); };
  const closeModal = () => { setShowModal(false); setForm(emptyForm); setEditingEntry(null); setPickedConfigLinks({}); setModalExamLocked(false); };

  // All distinct config links from existing entries — for the "pick from existing" picker in the modal
  const existingConfigLinks = (configEntries || []).flatMap(entry => {
    if (entry.id === editingEntry?.id) return [];
    const exam = exams.find(e => e.id === entry.examId);
    const examLabel = exam ? `${exam.type} — ${fmtDate(exam.mainStartDate)}` : "Unknown";
    const mp = normPairs(entry.mock);
    const np = normPairs(entry.main);
    return [
      ...mp.filter(p => p.configLink).map((p, j) => ({ label: `${examLabel} · Mock${mp.length > 1 ? ` P${j+1}` : ""}`, url: p.configLink })),
      ...np.filter(p => p.configLink).map((p, j) => ({ label: `${examLabel} · Main${np.length > 1 ? ` P${j+1}` : ""}`, url: p.configLink })),
    ];
  });

  const save = async () => {
    if (editingEntry) { await onUpdateConfigEntry(editingEntry.id, form); }
    else { await onSaveConfigEntry(form); }
    // Notify admin when content team adds/updates a config link
    const hasConfigLink = [...form.mock, ...form.main].some(p => p.configLink);
    if (role === "content" && hasConfigLink) {
      const exam = exams.find(e => e.id === form.examId);
      const examLabel = exam ? `${exam.type} — ${fmtDate(exam.mainStartDate)}` : form.examId;
      await onAddNotification({
        type: "config_link_updated",
        examId: form.examId,
        summary: `Config link ${editingEntry ? "updated" : "added"} for ${examLabel}`,
        createdAt: new Date().toISOString(),
        createdBy: currentUserEmail,
        read: false,
      });
    }
    closeModal();
  };

  const thBase = { fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", border: `1px solid ${C.border}`, whiteSpace: "nowrap" };
  const subThBase = { fontSize: 10, fontWeight: 600, color: C.muted, letterSpacing: 0.5, textTransform: "uppercase", border: `1px solid ${C.border}`, whiteSpace: "nowrap" };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 24 }}>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Config Library</h1>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {(role === "admin" || role === "content" || role === "super_admin") && (() => {
            const configNotifs = (notifications || []).filter(n => n.type === "config_link_updated" || n.type === "config_link_reminder");
            const unreadCount = configNotifs.filter(n => !n.read).length;
            const notifTypeMap = {
              config_link_updated:  { color: "#7c3aed", bg: "#f5f3ff", label: "Config Updated" },
              config_link_reminder: { color: "#d97706", bg: "#fef3c7", label: "Config Reminder" },
            };
            return (
              <div ref={notifRef} style={{ position: "relative" }}>
                <button
                  onClick={() => setShowNotifs(s => { if (!s) configNotifs.filter(n => !n.read).forEach(n => onMarkNotifRead(n.id)); return !s; })}
                  style={{ position: "relative", background: showNotifs ? C.accentLight : C.surface, border: `1.5px solid ${showNotifs ? C.accent : C.border}`, borderRadius: 10, padding: "8px 11px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={showNotifs ? C.accent : C.text} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                  {unreadCount > 0 && (
                    <span style={{ position: "absolute", top: -5, right: -5, background: "#ef4444", color: "#fff", borderRadius: "50%", width: 18, height: 18, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 800, border: "2px solid #fff" }}>
                      {unreadCount > 9 ? "9+" : unreadCount}
                    </span>
                  )}
                </button>
                {showNotifs && (
                  <div style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", width: 380, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 8px 32px rgba(0,0,0,0.12)", zIndex: 500, overflow: "hidden" }}>
                    <div style={{ padding: "13px 16px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: 800, fontSize: 14, color: C.text }}>Config Notifications</span>
                      {configNotifs.length > 0 && <button onClick={() => configNotifs.filter(n => !n.read).forEach(n => onMarkNotifRead(n.id))} style={{ background: "none", border: "none", fontSize: 11, fontWeight: 700, color: C.accent, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>Mark all read</button>}
                    </div>
                    <div style={{ maxHeight: 420, overflowY: "auto" }}>
                      {!configNotifs.length ? (
                        <div style={{ padding: "36px 16px", textAlign: "center", color: C.muted, fontSize: 13 }}>No notifications yet</div>
                      ) : configNotifs.map((n, i) => {
                        const tc = notifTypeMap[n.type] || { color: C.muted, bg: C.surfaceAlt, label: "Update" };
                        return (
                          <div key={n.id} style={{ padding: "12px 16px", borderBottom: i < configNotifs.length - 1 ? `1px solid ${C.border}` : "none", background: n.read ? C.surface : "#fafaf9", display: "flex", gap: 12, alignItems: "flex-start" }}>
                            <div style={{ width: 34, height: 34, borderRadius: "50%", background: tc.bg, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                              {n.type === "config_link_updated"  && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>}
                              {n.type === "config_link_reminder" && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={tc.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>}
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4, lineHeight: 1.4 }}>{n.summary}</div>
                              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                                <span style={{ fontSize: 10, fontWeight: 700, color: tc.color, background: tc.bg, borderRadius: 4, padding: "2px 6px" }}>{tc.label}</span>
                                <span style={{ fontSize: 11, color: C.muted }}>{timeAgo(n.createdAt)}</span>
                                {n.createdBy && <span style={{ fontSize: 11, color: C.muted }}>by {n.createdBy.split("@")[0]}</span>}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
          {can(role, "configs.write") && (
            <>
              <button onClick={downloadTemplate} title="Download CSV template" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Template
              </button>
              <button onClick={() => { setImportStatus(null); setShowImportModal(true); }} title="Import CSV" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 10V2M5 5l3-3 3 3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Import CSV
              </button>
              <button onClick={() => { setTrackerStatus(null); setShowTrackerModal(true); }} title="Import from master tracker" style={{ background: "#fefce8", border: `1px solid #fde68a`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: "#92400e", cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2 3h12v10H2zM2 6h12M5 3v10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Import Tracker
              </button>
            </>
          )}
        </div>
      </div>

      <div style={{ display: "flex", gap: 2, marginBottom: 24, borderBottom: `2px solid ${C.border}` }}>
        {PROGRAMS.map(p => (
          <button key={p.id} onClick={() => setProgramTab(p.id)} style={{ background: "none", border: "none", borderBottom: `2px solid ${programTab === p.id ? C.accent : "transparent"}`, marginBottom: -2, padding: "8px 20px", fontSize: 13, fontWeight: 700, cursor: "pointer", color: programTab === p.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s" }}>{p.label}</button>
        ))}
      </div>

      {tabRows.length === 0 ? (
        <EmptyState icon="📋" title="No exams yet" sub="Add exams in Exam Details — they'll appear here automatically." />
      ) : (() => {
        const totalPages = Math.ceil(tabRows.length / CONFIG_PAGE_SIZE);
        const pageRows = tabRows.slice((configPage - 1) * CONFIG_PAGE_SIZE, configPage * CONFIG_PAGE_SIZE);
        return (<>
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: 155 }} />
              <col /><col /><col /><col />
              <col style={{ width: 48 }} />
            </colgroup>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                <th rowSpan={2} style={{ ...thBase, width: "1px", padding: "6px 12px", textAlign: "left", color: C.muted }}>Exam</th>
                <th colSpan={2} style={{ ...thBase, padding: "6px 12px", textAlign: "center", color: "#2563eb", background: "#eff6ff" }}>Mock</th>
                <th colSpan={2} style={{ ...thBase, padding: "6px 12px", textAlign: "center", color: "#c2410c", background: "#fff7ed" }}>Main</th>
                <th rowSpan={2} style={{ width: "1px", border: `1px solid ${C.border}` }} />
              </tr>
              <tr style={{ background: C.surfaceAlt }}>
                {[["Assessment Link","#eff6ff"],["Config Link","#eff6ff"],["Assessment Link","#fff7ed"],["Config Link","#fff7ed"]].map(([h, bg], idx) => (
                  <th key={idx} style={{ ...subThBase, padding: "5px 12px", textAlign: "left", background: bg }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageRows.map(({ exam, entry }, i) => {
                const week = getWeek(exam.mainStartDate, exams);
                const batch = getBatch(exam, exams);
                const mockPairs = entry ? normPairs(entry.mock) : [];
                const mainPairs = entry ? normPairs(entry.main) : [];
                const numRows = Math.max(mockPairs.length, mainPairs.length, 1);
                const bg = i % 2 === 0 ? "#fff" : C.surfaceAlt;
                const cell = { verticalAlign: "middle", background: bg, border: `1px solid ${C.border}`, padding: "5px 12px" };
                return Array.from({ length: numRows }, (_, j) => (
                  <tr key={(entry?.id || exam.id) + "-" + j}>
                    {j === 0 && (
                      <td rowSpan={numRows} style={{ ...cell }}>
                        <div style={{ fontWeight: 700, color: C.text, fontSize: 12 }}>{exam.type}</div>
                        <div style={{ color: C.muted, fontSize: 10, marginTop: 2 }}>{[week && `W${week}`, batch && `B${batch}`, fmtDate(exam.mainStartDate)].filter(Boolean).join(" · ")}</div>
                      </td>
                    )}
                    <td style={cell}><CopyLinkCell url={mockPairs[j]?.assessmentLink} copiedUrl={copiedUrl} onCopy={copyUrl} /></td>
                    <td style={cell}><CopyLinkCell url={mockPairs[j]?.configLink} copiedUrl={copiedUrl} onCopy={copyUrl} /></td>
                    <td style={cell}><CopyLinkCell url={mainPairs[j]?.assessmentLink} copiedUrl={copiedUrl} onCopy={copyUrl} /></td>
                    <td style={cell}><CopyLinkCell url={mainPairs[j]?.configLink} copiedUrl={copiedUrl} onCopy={copyUrl} /></td>
                    {j === 0 && (
                      <td rowSpan={numRows} style={{ ...cell, textAlign: "center", whiteSpace: "nowrap" }}>
                        {can(role, "configs.write") && (
                          <div style={{ display: "flex", gap: 2, justifyContent: "center" }}>
                            <button
                              onClick={() => entry ? openEdit(entry) : openAdd(exam.id)}
                              title={entry ? "Edit" : "Add links"}
                              style={{ background: "none", border: "none", cursor: "pointer", color: entry ? C.muted : C.accent, padding: 4, display: "inline-flex", alignItems: "center", borderRadius: 4 }}
                            >
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M11.5 2.5a1.414 1.414 0 0 1 2 2L5 13H3v-2L11.5 2.5Z" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
                            </button>
                            {entry && (
                              <button onClick={() => setConfirmDelete(entry)} title="Delete" style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, padding: 4, display: "inline-flex", alignItems: "center", borderRadius: 4 }}>
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M6 4V3h4v1M5 4l.5 8h5l.5-8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ));
              })}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 14, padding: "0 2px" }}>
            <span style={{ fontSize: 12, color: C.muted }}>
              {(configPage - 1) * CONFIG_PAGE_SIZE + 1}–{Math.min(configPage * CONFIG_PAGE_SIZE, tabRows.length)} of {tabRows.length}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button onClick={() => setConfigPage(p => Math.max(1, p - 1))} disabled={configPage === 1}
                style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 14px", fontSize: 12, fontWeight: 600, cursor: configPage === 1 ? "not-allowed" : "pointer", color: configPage === 1 ? C.muted : C.text, fontFamily: "inherit" }}>
                ← Prev
              </button>
              {Array.from({ length: totalPages }, (_, k) => k + 1).map(pg => (
                <button key={pg} onClick={() => setConfigPage(pg)}
                  style={{ background: pg === configPage ? C.accent : C.surface, border: `1px solid ${pg === configPage ? C.accent : C.border}`, borderRadius: 7, padding: "5px 11px", fontSize: 12, fontWeight: 600, cursor: "pointer", color: pg === configPage ? "#fff" : C.text, fontFamily: "inherit" }}>
                  {pg}
                </button>
              ))}
              <button onClick={() => setConfigPage(p => Math.min(totalPages, p + 1))} disabled={configPage === totalPages}
                style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 14px", fontSize: 12, fontWeight: 600, cursor: configPage === totalPages ? "not-allowed" : "pointer", color: configPage === totalPages ? C.muted : C.text, fontFamily: "inherit" }}>
                Next →
              </button>
            </div>
          </div>
        )}
        </>);
      })()}

      {showModal && (
        <Modal title={editingEntry ? "Edit Config Entry" : "Add Config Entry"} onClose={closeModal}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <Field label="Exam" value={form.examId} onChange={v => setForm({ ...form, examId: v })}
              options={tabExams.map(e => ({ v: e.id, l: `${e.type} — ${fmtDate(e.mainStartDate)}` }))}
              disabled={modalExamLocked} />

            {/* Mock pairs */}
            <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 8, padding: "14px 16px" }}>
              <div style={{ fontSize: 10, fontWeight: 800, color: "#2563eb", letterSpacing: 1, textTransform: "uppercase", marginBottom: 12 }}>Mock</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {form.mock.map((pair, j) => (
                  <div key={j} style={{ display: "flex", flexDirection: "column", gap: 8, paddingBottom: j < form.mock.length - 1 ? 12 : 0, borderBottom: j < form.mock.length - 1 ? `1px solid #bfdbfe` : "none" }}>
                    {form.mock.length > 1 && <div style={{ fontSize: 10, color: "#2563eb", fontWeight: 700 }}>Pair {j + 1}</div>}
                    <Field label="Assessment Link" value={pair.assessmentLink} onChange={v => updatePair("mock", j, "assessmentLink", v)} disabled={!can(role, "configs.assessmentLink")} />
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <Field label="Config Link" value={pair.configLink} onChange={v => updatePair("mock", j, "configLink", v)} />
                      {existingConfigLinks.length > 0 && (
                        <select value={pickedConfigLinks[`mock-${j}`] || ""}
                          onChange={e => setPickedConfigLinks(prev => ({ ...prev, [`mock-${j}`]: e.target.value }))}
                          style={{ border: `1px solid #93c5fd`, borderRadius: 6, padding: "5px 8px", fontSize: 11, color: "#2563eb", background: "transparent", cursor: "pointer", fontFamily: "inherit", outline: "none" }}>
                          <option value="">— view config link from existing —</option>
                          {existingConfigLinks.map((c, idx) => <option key={idx} value={c.url}>{c.label}</option>)}
                        </select>
                      )}
                      {pickedConfigLinks[`mock-${j}`] && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6, background: "#dbeafe", border: "1px solid #93c5fd", borderRadius: 6, padding: "5px 10px" }}>
                          <a href={pickedConfigLinks[`mock-${j}`]} target="_blank" rel="noreferrer" style={{ color: "#1d4ed8", fontSize: 11, textDecoration: "underline", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{pickedConfigLinks[`mock-${j}`]}</a>
                          <CopyLinkCell url={pickedConfigLinks[`mock-${j}`]} copiedUrl={copiedUrl} onCopy={copyUrl} />
                        </div>
                      )}
                    </div>
                    {form.mock.length > 1 && <button onClick={() => removePair("mock", j)} style={{ alignSelf: "flex-start", background: "none", border: "none", cursor: "pointer", color: C.red, fontSize: 11, fontWeight: 600, padding: 0, fontFamily: "inherit" }}>Remove</button>}
                  </div>
                ))}
                <button onClick={() => addPair("mock")} style={{ alignSelf: "flex-start", background: "none", border: `1px dashed #93c5fd`, borderRadius: 6, cursor: "pointer", color: "#2563eb", fontSize: 11, fontWeight: 600, padding: "5px 12px", fontFamily: "inherit" }}>+ Add Pair</button>
              </div>
            </div>

            {/* Main pairs */}
            <div style={{ background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, padding: "14px 16px" }}>
              <div style={{ fontSize: 10, fontWeight: 800, color: "#c2410c", letterSpacing: 1, textTransform: "uppercase", marginBottom: 12 }}>Main</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {form.main.map((pair, j) => (
                  <div key={j} style={{ display: "flex", flexDirection: "column", gap: 8, paddingBottom: j < form.main.length - 1 ? 12 : 0, borderBottom: j < form.main.length - 1 ? `1px solid #fed7aa` : "none" }}>
                    {form.main.length > 1 && <div style={{ fontSize: 10, color: "#c2410c", fontWeight: 700 }}>Pair {j + 1}</div>}
                    <Field label="Assessment Link" value={pair.assessmentLink} onChange={v => updatePair("main", j, "assessmentLink", v)} disabled={!can(role, "configs.assessmentLink")} />
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <Field label="Config Link" value={pair.configLink} onChange={v => updatePair("main", j, "configLink", v)} />
                      {existingConfigLinks.length > 0 && (
                        <select value={pickedConfigLinks[`main-${j}`] || ""}
                          onChange={e => setPickedConfigLinks(prev => ({ ...prev, [`main-${j}`]: e.target.value }))}
                          style={{ border: `1px solid #fb923c`, borderRadius: 6, padding: "5px 8px", fontSize: 11, color: "#c2410c", background: "transparent", cursor: "pointer", fontFamily: "inherit", outline: "none" }}>
                          <option value="">— view config link from existing —</option>
                          {existingConfigLinks.map((c, idx) => <option key={idx} value={c.url}>{c.label}</option>)}
                        </select>
                      )}
                      {pickedConfigLinks[`main-${j}`] && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6, background: "#ffedd5", border: "1px solid #fb923c", borderRadius: 6, padding: "5px 10px" }}>
                          <a href={pickedConfigLinks[`main-${j}`]} target="_blank" rel="noreferrer" style={{ color: "#9a3412", fontSize: 11, textDecoration: "underline", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{pickedConfigLinks[`main-${j}`]}</a>
                          <CopyLinkCell url={pickedConfigLinks[`main-${j}`]} copiedUrl={copiedUrl} onCopy={copyUrl} />
                        </div>
                      )}
                    </div>
                    {form.main.length > 1 && <button onClick={() => removePair("main", j)} style={{ alignSelf: "flex-start", background: "none", border: "none", cursor: "pointer", color: C.red, fontSize: 11, fontWeight: 600, padding: 0, fontFamily: "inherit" }}>Remove</button>}
                  </div>
                ))}
                <button onClick={() => addPair("main")} style={{ alignSelf: "flex-start", background: "none", border: `1px dashed #fb923c`, borderRadius: 6, cursor: "pointer", color: "#c2410c", fontSize: 11, fontWeight: 600, padding: "5px 12px", fontFamily: "inherit" }}>+ Add Pair</button>
              </div>
            </div>

            <Divider />
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={closeModal}>Cancel</Btn>
              <Btn onClick={save} disabled={!form.examId}>{editingEntry ? "Save Changes" : "Save Entry"}</Btn>
            </div>
          </div>
        </Modal>
      )}

      {confirmDelete && (() => {
        const exam = exams.find(e => e.id === confirmDelete.examId);
        return (
          <Modal title="Delete Entry" onClose={() => setConfirmDelete(null)}>
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <p style={{ margin: 0, color: C.text, fontSize: 14 }}>Delete the config entry for <strong>{exam?.type}</strong> ({fmtDate(exam?.mainStartDate)})? This cannot be undone.</p>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                <Btn variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Btn>
                <Btn variant="danger" onClick={async () => { await onDeleteConfigEntry(confirmDelete.id); setConfirmDelete(null); }}>Delete</Btn>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Import Master Tracker modal */}
      {showTrackerModal && (
        <Modal title="Import from Master Tracker" onClose={() => { setShowTrackerModal(false); setTrackerStatus(null); setTrackerPreview(null); }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ background: "#fefce8", border: `1px solid #fde68a`, borderRadius: 8, padding: "12px 14px", fontSize: 12, color: "#92400e", lineHeight: 1.7 }}>
              Reads your master tracker CSV and extracts links from:<br />
              <strong>Mock Assessment Link · Mock Config Link · Main Assessment Link · Main Config Link</strong><br />
              Each row is matched to an exam using <strong>Assessment Week + Batch Number + Assessment Date + Domain</strong>.<br />
              Domain mapping: Prelims → Preliminary Online · DSA → DSA · Prelims+DSA → Placement Online · Offline → Offline Placement.
            </div>

            {trackerStatus === null && !trackerPreview && (
              <>
                <input ref={trackerFileInputRef} type="file" accept=".csv,.tsv,text/csv,text/plain" style={{ display: "none" }}
                  onChange={async e => {
                    const f = e.target.files[0]; e.target.value = "";
                    if (!f) return;
                    try { const rows = await parseTrackerFile(f); setTrackerPreview(rows.length ? rows : []); }
                    catch (err) { setTrackerPreview({ error: String(err) }); }
                  }} />
                <div
                  onClick={() => trackerFileInputRef.current?.click()}
                  style={{ border: `2px dashed #fde68a`, borderRadius: 10, padding: "32px 20px", textAlign: "center", cursor: "pointer", color: C.muted, fontSize: 13 }}
                  onDragOver={e => e.preventDefault()}
                  onDrop={async e => {
                    e.preventDefault(); const f = e.dataTransfer.files[0]; if (!f) return;
                    try { const rows = await parseTrackerFile(f); setTrackerPreview(rows.length ? rows : []); }
                    catch (err) { setTrackerPreview({ error: String(err) }); }
                  }}
                >
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 8 }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  <div style={{ fontWeight: 600, color: C.text, marginBottom: 4 }}>Drop tracker CSV here or click to browse</div>
                  <div style={{ fontSize: 11 }}>Only .csv files · Assessment Date column required for matching</div>
                </div>
              </>
            )}

            {trackerStatus === null && trackerPreview && !Array.isArray(trackerPreview) && (
              <div style={{ background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: 8, padding: "12px 14px", fontSize: 12, color: C.red }}>
                <strong>Parse error:</strong> {trackerPreview.error}<br />
                <span style={{ color: C.muted }}>Make sure the file is a CSV or TSV exported from your tracker.</span>
              </div>
            )}

            {trackerStatus === null && Array.isArray(trackerPreview) && (() => {
              const withLinks = trackerPreview.filter(r => r.hasLinks);
              const matched   = withLinks.filter(r => r.matchedExam);
              const unmatched = withLinks.filter(r => !r.matchedExam);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ fontSize: 12, color: C.muted }}>
                    Found <strong style={{ color: C.text }}>{withLinks.length}</strong> rows with links —&nbsp;
                    <strong style={{ color: C.green }}>{matched.length}</strong> matched,&nbsp;
                    <strong style={{ color: unmatched.length ? C.red : C.muted }}>{unmatched.length}</strong> unmatched.
                  </div>
                  <div style={{ maxHeight: 260, overflowY: "auto", border: `1px solid ${C.border}`, borderRadius: 8 }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, tableLayout: "fixed" }}>
                      <colgroup>
                        <col style={{ width: 70 }} />
                        <col style={{ width: 90 }} />
                        <col style={{ width: 80 }} />
                        <col />
                        <col />
                      </colgroup>
                      <thead>
                        <tr style={{ background: C.surfaceAlt }}>
                          {["Raw Date", "Parsed Date", "Domain", "Mapped Type", "Matched Exam"].map(h => (
                            <th key={h} style={{ padding: "5px 8px", textAlign: "left", fontWeight: 700, color: C.muted, borderBottom: `1px solid ${C.border}` }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {withLinks.map((r, i) => (
                          <tr key={i} style={{ background: r.matchedExam ? (i%2===0?"#fff":C.surfaceAlt) : "#fef2f2" }}>
                            <td style={{ padding: "4px 8px", borderBottom: `1px solid ${C.border}` }}>{r.rawDate}</td>
                            <td style={{ padding: "4px 8px", borderBottom: `1px solid ${C.border}`, color: r.date !== r.rawDate ? C.blue : C.text }}>{r.date || "—"}</td>
                            <td style={{ padding: "4px 8px", borderBottom: `1px solid ${C.border}` }}>{r.domain}</td>
                            <td style={{ padding: "4px 8px", borderBottom: `1px solid ${C.border}`, color: r.mappedType === "—" ? C.red : C.text }}>{r.mappedType}</td>
                            <td style={{ padding: "4px 8px", borderBottom: `1px solid ${C.border}`, color: r.matchedExam ? C.green : C.red, fontWeight: 600 }}>
                              {r.matchedExam ? `${r.matchedExam.type} (${r.matchedExam.mainStartDate})` : "No match"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                    <Btn variant="secondary" onClick={() => setTrackerPreview(null)}>Back</Btn>
                    <Btn onClick={() => importTracker(trackerPreview)} disabled={!matched.length}>
                      Import {matched.length} matched row{matched.length !== 1 ? "s" : ""}
                    </Btn>
                  </div>
                </div>
              );
            })()}

            {trackerStatus === "importing" && (
              <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>
                <div style={{ marginBottom: 8, fontWeight: 600, color: C.text }}>Importing…</div>
                Reading tracker and writing entries, please wait.
              </div>
            )}

            {trackerStatus && trackerStatus !== "importing" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ background: trackerStatus.errors > 0 ? "#fef3c7" : "#dcfce7", border: `1px solid ${trackerStatus.errors > 0 ? "#fde68a" : "#86efac"}`, borderRadius: 8, padding: "12px 16px", fontSize: 13 }}>
                  <div style={{ fontWeight: 700, color: C.text, marginBottom: 6 }}>Import complete</div>
                  <div style={{ color: C.muted, lineHeight: 1.8 }}>
                    <span style={{ color: C.green, fontWeight: 700 }}>{trackerStatus.added}</span> entries created &nbsp;·&nbsp;
                    <span style={{ color: C.blue, fontWeight: 700 }}>{trackerStatus.updated}</span> entries updated &nbsp;·&nbsp;
                    <span style={{ color: C.muted, fontWeight: 700 }}>{trackerStatus.skipped}</span> rows skipped (no links)
                    {trackerStatus.errors > 0 && <> &nbsp;·&nbsp; <span style={{ color: C.red, fontWeight: 700 }}>{trackerStatus.errors}</span> rows couldn't be matched to an exam</>}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <Btn variant="secondary" onClick={() => setTrackerStatus(null)}>Import Another</Btn>
                  <Btn onClick={() => { setShowTrackerModal(false); setTrackerStatus(null); }}>Done</Btn>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Import CSV modal */}
      {showImportModal && (
        <Modal title="Import Config Links from CSV" onClose={() => { setShowImportModal(false); setImportStatus(null); }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", fontSize: 12, color: C.muted, lineHeight: 1.7 }}>
              <div style={{ fontWeight: 700, color: C.text, marginBottom: 4 }}>How it works</div>
              1. Click <strong>Template</strong> to download a pre-filled CSV with all {programTab} exam rows.<br />
              2. Open in Excel or Google Sheets, fill in the link columns, save as CSV.<br />
              3. Upload the filled CSV here — existing entries will be updated, new ones created.
            </div>

            {importStatus === null && (
              <>
                <input ref={fileInputRef} type="file" accept=".csv,text/csv" style={{ display: "none" }}
                  onChange={e => { if (e.target.files[0]) importCSV(e.target.files[0]); e.target.value = ""; }} />
                <div
                  onClick={() => fileInputRef.current?.click()}
                  style={{ border: `2px dashed ${C.border}`, borderRadius: 10, padding: "32px 20px", textAlign: "center", cursor: "pointer", color: C.muted, fontSize: 13, transition: "border-color 0.15s" }}
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) importCSV(f); }}
                >
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 8 }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  <div style={{ fontWeight: 600, color: C.text, marginBottom: 4 }}>Drop CSV here or click to browse</div>
                  <div style={{ fontSize: 11 }}>Only .csv files are accepted</div>
                </div>
              </>
            )}

            {importStatus === "importing" && (
              <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>
                <div style={{ marginBottom: 8, fontWeight: 600, color: C.text }}>Importing…</div>
                Writing entries to database, please wait.
              </div>
            )}

            {importStatus && importStatus !== "importing" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ background: importStatus.errors > 0 ? "#fef3c7" : "#dcfce7", border: `1px solid ${importStatus.errors > 0 ? "#fde68a" : "#86efac"}`, borderRadius: 8, padding: "12px 16px", fontSize: 13 }}>
                  <div style={{ fontWeight: 700, color: C.text, marginBottom: 6 }}>Import complete</div>
                  <div style={{ color: C.muted, lineHeight: 1.8 }}>
                    <span style={{ color: C.green, fontWeight: 700 }}>{importStatus.added}</span> entries created &nbsp;·&nbsp;
                    <span style={{ color: C.blue, fontWeight: 700 }}>{importStatus.updated}</span> entries updated
                    {importStatus.errors > 0 && <> &nbsp;·&nbsp; <span style={{ color: C.red, fontWeight: 700 }}>{importStatus.errors}</span> rows skipped (unrecognised exam ID)</>}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <Btn variant="secondary" onClick={() => setImportStatus(null)}>Import Another</Btn>
                  <Btn onClick={() => { setShowImportModal(false); setImportStatus(null); }}>Done</Btn>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Page: Results ─────────────────────────────────────────────────────────────

const ONLINE_CSV_HEADERS = ["Student UID", "Student Name", "Phone Number", "Email ID", "Exam", "User Attempt Start Date Time", "Problem Solving Coding Score", "Aptitude and Verbal Ability MCQs Score", "Technical MCQs Score", "Overall User Score", "User Report Link", "Clearance Status"];
const OFFLINE_CSV_HEADERS = ["Student ID", "Student Name", "Phone Number", "Email ID", "Exam", "Score", "Status", "Bucket"];
const RESULTS_HEADER_MAP = {
  studentId:       ["student uid", "student id", "studentid", "uid", "id"],
  name:            ["student name", "name"],
  phone:           ["phone number", "phone", "mobile", "mobile number"],
  email:           ["email id", "email", "email address"],
  examName:        ["exam", "exam name"],
  attemptStartAt:  ["user attempt start date time", "attempt start date time", "attempt start"],
  scoreCoding:      ["problem solving coding score", "problem solving coding", "coding score"],
  scoreAptitude:    ["aptitude and verbal ability mcqs score", "aptitude and verbal ability mcqs", "aptitude score"],
  scoreTechnical:   ["technical mcqs score", "technical mcqs", "technical score"],
  overallScore:     ["overall user score", "overall score"],
  reportLink:       ["user report link", "report link"],
  clearanceStatus:  ["clearance status"],
  score:     ["score"],
  status:    ["status"],
  bucket:    ["bucket"],
  interviewTemplate: ["interview template", "template", "interview"],
};
function getCol(row, field) {
  const names = RESULTS_HEADER_MAP[field];
  for (const h of Object.keys(row)) {
    if (names.includes(h.trim().toLowerCase())) return (row[h] || "").trim();
  }
  return "";
}
function normalizeBucket(raw) {
  const m = raw.trim().toUpperCase().match(/[ABC]$/);
  return m ? m[0] : "";
}
function clearanceBadge(status) {
  const s = (status || "").trim();
  const l = s.toLowerCase();
  if (!s) return <Badge color="gray">—</Badge>;
  if (l.includes("clear") && !l.includes("not")) return <Badge color="green">{s}</Badge>;
  if (l.includes("not") || l.includes("fail") || l.includes("reject")) return <Badge color="red">{s}</Badge>;
  return <Badge color="gray">{s}</Badge>;
}

// ─── Results Directory ─────────────────────────────────────────────────────────
// Topin results CSVs, stored exactly as downloaded (every exam has different subject/section
// columns, so nothing is assumed about the file beyond four identity columns). It's the source of
// students' contact details: an eligibility upload looks each UID up here to fill in a missing
// Name / Mobile / Email. Stored as resultsFiles/{id} (metadata) plus chunked subcollections —
// rows/{n} (the full file) and students/{n} (just UID/Name/Mobile/Email, so the lookup doesn't
// have to download every score column) — since one big export can exceed Firestore's 1 MB doc cap.

const RESULTS_DIR_COL_ALIASES = {
  uid:   ["student uid", "uid", "user uid", "user id", "userid", "student id", "studentid", "candidate uid", "candidate id", "learner id"],
  name:  ["student name", "name", "full name", "candidate name", "learner name", "user full name"],
  phone: ["phone number", "phone", "mobile", "mobile number", "mobile no", "phone no", "contact number", "contact no", "whatsapp number"],
  email: ["email id", "email", "email address", "user email", "mail id", "e mail", "student email", "candidate email"],
};
const RESULTS_DIR_COL_LABELS = { uid: "Student UID", name: "Name", phone: "Mobile", email: "Email" };
const normHeader = (h) => String(h || "").toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();

// Column index for each identity field (-1 = not found). Only UID is required.
function detectDirCols(headers) {
  const norm = headers.map(normHeader);
  const cols = {};
  for (const [field, aliases] of Object.entries(RESULTS_DIR_COL_ALIASES)) {
    cols[field] = norm.findIndex(h => aliases.includes(h));
  }
  return cols;
}

// Full RFC 4180 parse (quoted commas, "" escapes, line breaks inside quotes) — Topin exports can
// carry free-text columns, which the simple parseCSV used elsewhere would split wrongly.
function parseCsvRows(text) {
  const src = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], cur = "", inQ = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cur); rows.push(row); row = []; cur = "";
    } else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows.map(r => r.map(v => v.trim())).filter(r => r.some(v => v !== ""));
}

// Splits into pieces whose JSON stays well under Firestore's ~1 MB per-field limit.
function chunkByBytes(items, maxChars = 450000) {
  const chunks = [];
  let cur = [], size = 2;
  for (const it of items) {
    const len = JSON.stringify(it).length + 1;
    if (cur.length && size + len > maxChars) { chunks.push(cur); cur = []; size = 2; }
    cur.push(it); size += len;
  }
  if (cur.length || chunks.length === 0) chunks.push(cur);
  return chunks;
}

async function loadResultsChunks(fileId, sub, count) {
  const snaps = await Promise.all(Array.from({ length: count || 0 }, (_, i) => getDoc(doc(db, "resultsFiles", fileId, sub, String(i)))));
  return snaps.flatMap(sn => (sn.exists() ? JSON.parse(sn.data().data) : []));
}

// UID -> { name, phone, email, fileName } across every non-deleted results file. Files are applied
// oldest first, so the most recently uploaded file wins, but a blank field never wipes out a value
// an older file had.
async function loadDirectoryLookup(files) {
  const active = (files || []).filter(f => !f.deletedAt).sort((a, b) => (a.uploadedAt || "").localeCompare(b.uploadedAt || ""));
  const lists = await Promise.all(active.map(f => loadResultsChunks(f.id, "students", f.studentChunks).then(rows => ({ f, rows }))));
  const map = new Map();
  for (const { f, rows } of lists) {
    for (const [uid, name, phone, email] of rows) {
      const k = normUid(uid);
      if (!k) continue;
      const prev = map.get(k) || {};
      map.set(k, {
        name: name || prev.name || "", phone: phone || prev.phone || "", email: email || prev.email || "",
        fileName: resultsFileLabel(f), uploadedAt: f.uploadedAt,
      });
    }
  }
  return map;
}

const PI_FIELD_LABELS = { name: "Name", phone: "Mobile", email: "Email" };
function samePi(a, b, field) {
  if (field === "phone") return a.replace(/\D/g, "").slice(-10) === b.replace(/\D/g, "").slice(-10);
  const n = (v) => v.trim().toLowerCase().replace(/\s+/g, " ");
  return n(a) === n(b);
}
// Field by field: a value in the POC's CSV wins (flagged if it differs from the Directory); a blank
// is filled from the Directory; anything still blank is listed in `missing`.
function enrichEligibilityRows(rows, lookup) {
  return rows.map(r => {
    if (r.action === "error") return r;
    const d = lookup ? lookup.get(normUid(r.studentId)) : null;
    const out = { ...r, mismatches: [], missing: [], dirFile: d ? d.fileName : "" };
    let fromCsv = false, fromDir = false;
    for (const f of ["name", "phone", "email"]) {
      const csv = (r[f] || "").trim();
      const dir = d ? (d[f] || "").trim() : "";
      if (csv) {
        fromCsv = true;
        if (dir && !samePi(csv, dir, f)) out.mismatches.push(`${PI_FIELD_LABELS[f]} differs from Results Directory: ${dir}`);
      } else if (dir) {
        out[f] = dir;
        fromDir = true;
      }
      if (!out[f]) out.missing.push(PI_FIELD_LABELS[f]);
    }
    out.detailsFrom = fromCsv && fromDir ? "mixed" : fromDir ? "directory" : fromCsv ? "csv" : "missing";
    return out;
  });
}
function missingPiFields(e) {
  return ["name", "phone", "email"].filter(f => !(e[f] || "").trim()).map(f => PI_FIELD_LABELS[f]);
}

// How a results file is named everywhere it's shown — the exam it belongs to, not its file name
// (Topin downloads don't say which exam they're from). Older files without exam info fall back
// to the file name.
function resultsFileLabel(f) {
  if (!f) return "";
  const name = (f.examName || "").trim() || f.fileName || "Results file";
  return f.examDate ? `${name} · ${fmtDate(f.examDate)}` : name;
}

function ResultsDirectoryTab({ files, role, onUpload, onUpdate, onDelete, onRestore, onPurge }) {
  const canWrite = can(role, "resultsDirectory.write");
  const [showUpload, setShowUpload] = useState(false);
  const [preview, setPreview] = useState(null); // { fileName, headers, rows, cols } | { error }
  const [status, setStatus] = useState(null); // null | "uploading" | { studentCount, backfilled } | { failed }
  const [viewing, setViewing] = useState(null); // { file, rows (null while loading), error }
  const [viewSearch, setViewSearch] = useState("");
  const [viewPage, setViewPage] = useState(1);
  const [confirm, setConfirm] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [editing, setEditing] = useState(null); // { file, examName, examDate }
  const [listSearch, setListSearch] = useState("");
  const fileRef = useRef(null);
  const purgeRequested = useRef(new Set());
  const VIEW_PAGE_SIZE = 50;

  // Permanently deletes files that have sat in Deleted past the retention window (no backend
  // scheduler — runs from any admin session that opens this tab).
  useEffect(() => {
    if (!canWrite) return;
    const cutoff = Date.now() - ELIG_UPLOAD_RETENTION_MS;
    for (const f of files || []) {
      if (!f.deletedAt || Date.parse(f.deletedAt) >= cutoff || purgeRequested.current.has(f.id)) continue;
      purgeRequested.current.add(f.id);
      onPurge(f).catch(err => console.error("results file purge failed:", err));
    }
  }, [files, canWrite, onPurge]);

  const q = listSearch.trim().toLowerCase();
  const sorted = [...(files || [])]
    .filter(f => !q || [f.examName, f.fileName, f.uploadedBy, f.examDate ? fmtDate(f.examDate) : ""].some(v => (v || "").toLowerCase().includes(q)))
    .sort((a, b) => (b.examDate || "").localeCompare(a.examDate || "") || (b.uploadedAt || "").localeCompare(a.uploadedAt || ""));
  const examNameSuggestions = [...new Set([...EXAM_TITLE_PRESETS, ...(files || []).map(f => (f.examName || "").trim()).filter(Boolean)])];
  const active = sorted.filter(f => !f.deletedAt);
  const deleted = sorted.filter(f => f.deletedAt);

  const readFile = async (file) => {
    setStatus(null);
    try {
      const all = parseCsvRows(await file.text());
      if (all.length < 2) throw new Error("No rows found — the file needs a header row and at least one student.");
      const headers = all[0];
      const rows = all.slice(1).map(r => headers.map((_, i) => r[i] ?? ""));
      setPreview({ fileName: file.name, headers, rows, cols: detectDirCols(headers), examName: "", examDate: "" });
    } catch (err) {
      setPreview({ error: err.message || String(err) });
    }
  };

  const upload = async () => {
    setStatus("uploading");
    try {
      const res = await onUpload(preview);
      setStatus(res);
      setPreview(null);
    } catch (err) {
      console.error("results upload failed:", err);
      setStatus({ failed: err.message || String(err) });
    }
  };

  const openView = async (f) => {
    setViewing({ file: f, rows: null });
    setViewSearch("");
    setViewPage(1);
    try {
      setViewing({ file: f, rows: await loadResultsChunks(f.id, "rows", f.rowChunks) });
    } catch (err) {
      setViewing({ file: f, rows: [], error: err.message || String(err) });
    }
  };

  const download = async (f) => {
    setBusyId(`dl:${f.id}`);
    try {
      const rows = viewing?.file?.id === f.id && viewing.rows ? viewing.rows : await loadResultsChunks(f.id, "rows", f.rowChunks);
      const name = /\.csv$/i.test(f.fileName || "") ? f.fileName : `${f.fileName || "results"}.csv`;
      downloadRowsCsv(name, [f.headers || [], ...rows]);
    } catch (err) {
      alert(`Download failed: ${err.message || err}`);
    } finally {
      setBusyId(null);
    }
  };

  const thS = { fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", border: `1px solid ${C.border}`, whiteSpace: "nowrap", padding: "6px 12px", textAlign: "left", color: C.muted, background: C.surfaceAlt };
  const colSummary = (f) => ["uid", "name", "phone", "email"].map(k => `${RESULTS_DIR_COL_LABELS[k]}: ${f.cols?.[k] || "—"}`).join(" · ");

  const fileTable = (list, isDeleted) => (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
        <thead>
          <tr>
            <th style={thS}>Exam</th>
            <th style={thS}>Uploaded On</th>
            <th style={thS}>File</th>
            <th style={thS}>Uploaded By</th>
            <th style={thS}>Students</th>
            {isDeleted && <th style={thS}>Deleted</th>}
            <th style={{ ...thS, width: "1px" }} />
          </tr>
        </thead>
        <tbody>
          {list.map((f, i) => {
            const cell = { verticalAlign: "middle", background: i % 2 === 0 ? "#fff" : C.surfaceAlt, border: `1px solid ${C.border}`, padding: "8px 12px", color: isDeleted ? C.muted : C.text };
            const daysLeft = isDeleted ? Math.max(0, Math.ceil((Date.parse(f.deletedAt) + ELIG_UPLOAD_RETENTION_MS - Date.now()) / 86400000)) : 0;
            return (
              <tr key={f.id}>
                <td style={cell}>
                  {f.examName
                    ? <>
                        <div style={{ fontWeight: 800, color: isDeleted ? C.muted : C.text }}>{f.examName}</div>
                        <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{f.examDate ? fmtDate(f.examDate) : "Date not set"}</div>
                      </>
                    : <div style={{ fontSize: 11, color: C.red, fontWeight: 700 }}>⚠️ Exam not set{canWrite && !isDeleted ? " — click Edit" : ""}</div>}
                </td>
                <td style={{ ...cell, whiteSpace: "nowrap" }}>{fmtDateTimeShort(f.uploadedAt)}</td>
                <td style={cell}>
                  <div>{f.fileName || "—"}</div>
                  <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{(f.headers || []).length} columns · {colSummary(f)}</div>
                </td>
                <td style={cell}>{f.uploadedBy || "—"}</td>
                <td style={{ ...cell, whiteSpace: "nowrap" }}><strong>{f.studentCount ?? 0}</strong>{f.rowCount !== f.studentCount ? <span style={{ fontSize: 11, color: C.muted }}> · {f.rowCount} rows</span> : null}</td>
                {isDeleted && (
                  <td style={cell}>
                    <div style={{ whiteSpace: "nowrap" }}>{fmtDateTimeShort(f.deletedAt)}</div>
                    <div style={{ fontSize: 11 }}>by {f.deletedBy || "—"}</div>
                    <div style={{ fontSize: 11, color: C.red, fontWeight: 700 }}>{daysLeft} day{daysLeft === 1 ? "" : "s"} left</div>
                  </td>
                )}
                <td style={cell}>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Btn variant="secondary" size="sm" onClick={() => openView(f)}>View</Btn>
                    {canWrite && !isDeleted && <Btn variant="secondary" size="sm" onClick={() => setEditing({ file: f, examName: f.examName || "", examDate: f.examDate || "" })}>Edit</Btn>}
                    <Btn variant="secondary" size="sm" disabled={busyId === `dl:${f.id}`} onClick={() => download(f)}>{busyId === `dl:${f.id}` ? "Preparing…" : "Download CSV"}</Btn>
                    {canWrite && !isDeleted && <Btn variant="danger" size="sm" onClick={() => setConfirm(f)}>Delete</Btn>}
                    {canWrite && isDeleted && (
                      <Btn size="sm" disabled={busyId === `rs:${f.id}`} onClick={async () => {
                        setBusyId(`rs:${f.id}`);
                        try { await onRestore(f); } catch (err) { alert(`Restore failed: ${err.message || err}`); } finally { setBusyId(null); }
                      }}>{busyId === `rs:${f.id}` ? "Restoring…" : "Restore"}</Btn>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  // ── Upload preview stats ──
  let pv = null;
  if (preview && !preview.error) {
    const uidIdx = preview.cols.uid;
    const uids = uidIdx >= 0 ? preview.rows.map(r => normUid(r[uidIdx])) : [];
    const withUid = uids.filter(Boolean);
    const unique = new Set(withUid);
    pv = { noUid: preview.rows.length - withUid.length, unique: unique.size, dupes: withUid.length - unique.size };
  }
  const setCol = (field, idx) => setPreview(p => ({ ...p, cols: { ...p.cols, [field]: idx } }));

  // ── View modal rows ──
  let viewRows = [], viewTotalPages = 1;
  if (viewing?.rows) {
    const q = viewSearch.trim().toLowerCase();
    viewRows = q ? viewing.rows.filter(r => r.some(v => String(v).toLowerCase().includes(q))) : viewing.rows;
    viewTotalPages = Math.max(1, Math.ceil(viewRows.length / VIEW_PAGE_SIZE));
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
        <div style={{ fontSize: 12, color: C.muted, maxWidth: 720, lineHeight: 1.6 }}>
          Topin results files, stored as downloaded. Download one to work out who cleared, then upload the eligible students on the Interview Eligibility tab — any missing Name / Mobile / Email is filled in from here by Student UID.
        </div>
        {canWrite && <Btn onClick={() => { setPreview(null); setStatus(null); setShowUpload(true); }}>Upload Results CSV</Btn>}
      </div>
      {(files || []).length > 0 && (
        <div style={{ marginBottom: 14, position: "relative", width: 320, maxWidth: "100%" }}>
          <input value={listSearch} onChange={e => setListSearch(e.target.value)} placeholder="Search by exam name, date or file" style={{ ...inputS, width: "100%", paddingRight: listSearch ? 28 : 10 }} />
          {listSearch && (
            <button onClick={() => setListSearch("")} title="Clear search" style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, padding: 2 }}>✕</button>
          )}
        </div>
      )}

      {active.length === 0 && q
        ? <EmptyState icon="🔍" title="No matching results files" sub={`Nothing matches "${listSearch.trim()}".`} />
        : active.length === 0
        ? <EmptyState icon="📚" title="No results files yet" sub={canWrite ? "Upload a results CSV downloaded from Topin to get started." : "An admin uploads Topin results files here."} />
        : fileTable(active, false)}

      {deleted.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: C.text }}>Deleted ({deleted.length})</div>
          <div style={{ fontSize: 12, color: C.muted, margin: "2px 0 10px" }}>
            Restorable for {ELIG_UPLOAD_RETENTION_DAYS} days after deletion, then permanently deleted. Deleted files aren't used to fill in student details.
          </div>
          {fileTable(deleted, true)}
        </div>
      )}

      {showUpload && (
        <Modal title="Upload Results CSV" width={900} onClose={() => { setShowUpload(false); setPreview(null); setStatus(null); }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", fontSize: 12, color: C.muted, lineHeight: 1.7 }}>
              <div style={{ fontWeight: 700, color: C.text, marginBottom: 4 }}>How it works</div>
              Upload the results CSV exactly as downloaded from Topin — all columns are kept, whatever the exam's subjects or sections.
              The app finds the <strong>Student UID</strong>, Name, Mobile and Email columns automatically; check them in the preview and change any that are wrong. Only the UID column is required.
            </div>

            {!preview && status !== "uploading" && !(status && typeof status === "object") && (
              <>
                <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: "none" }}
                  onChange={e => { if (e.target.files[0]) readFile(e.target.files[0]); e.target.value = ""; }} />
                <div
                  onClick={() => fileRef.current?.click()}
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) readFile(f); }}
                  style={{ border: `2px dashed ${C.border}`, borderRadius: 10, padding: "32px 20px", textAlign: "center", cursor: "pointer", color: C.muted, fontSize: 13 }}
                >
                  <div style={{ fontWeight: 600, color: C.text, marginBottom: 4 }}>Drop the Topin results CSV here or click to browse</div>
                  <div style={{ fontSize: 11 }}>Only .csv files are accepted</div>
                </div>
              </>
            )}

            {preview?.error && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontSize: 12, color: C.red }}>{preview.error}</div>
                <div><Btn variant="secondary" onClick={() => setPreview(null)}>Choose Another File</Btn></div>
              </div>
            )}

            {preview && !preview.error && status !== "uploading" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ fontSize: 12, color: C.muted }}>
                  <strong style={{ color: C.text }}>{preview.fileName}</strong> · {preview.rows.length} rows · {preview.headers.length} columns ·{" "}
                  <span style={{ color: C.green, fontWeight: 700 }}>{pv.unique} students</span>
                  {pv.noUid > 0 && <> · <span style={{ color: C.red, fontWeight: 700 }}>{pv.noUid} rows without a UID</span> (kept in the file, not used for lookups)</>}
                  {pv.dupes > 0 && <> · <span style={{ color: C.red, fontWeight: 700 }}>{pv.dupes} repeated UIDs</span> (the last row is used)</>}
                </div>
                <datalist id="results-exam-names">{examNameSuggestions.map(n => <option key={n} value={n} />)}</datalist>
                <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
                  <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, display: "flex", flexDirection: "column", gap: 4 }}>
                    Exam name (required)
                    <input list="results-exam-names" value={preview.examName} onChange={e => setPreview(p => ({ ...p, examName: e.target.value }))}
                      placeholder="e.g. Offline Placement Exam — Cycle 12" style={{ ...inputS, borderColor: preview.examName.trim() ? C.border : C.red }} />
                  </label>
                  <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, display: "flex", flexDirection: "column", gap: 4 }}>
                    Exam date (required)
                    <input type="date" value={preview.examDate} onChange={e => setPreview(p => ({ ...p, examDate: e.target.value }))}
                      style={{ ...inputS, borderColor: preview.examDate ? C.border : C.red }} />
                  </label>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 10 }}>
                  {["uid", "name", "phone", "email"].map(field => (
                    <label key={field} style={{ fontSize: 11, fontWeight: 700, color: C.muted, display: "flex", flexDirection: "column", gap: 4 }}>
                      {RESULTS_DIR_COL_LABELS[field]} column{field === "uid" ? " (required)" : ""}
                      <select value={preview.cols[field]} onChange={e => setCol(field, Number(e.target.value))}
                        style={{ ...inputS, borderColor: field === "uid" && preview.cols.uid < 0 ? C.red : C.border }}>
                        <option value={-1}>{field === "uid" ? "— choose a column —" : "— none —"}</option>
                        {preview.headers.map((h, i) => <option key={i} value={i}>{h || `(column ${i + 1})`}</option>)}
                      </select>
                    </label>
                  ))}
                </div>
                {preview.cols.uid < 0 ? (
                  <div style={{ fontSize: 12, color: C.red }}>Couldn't find the Student UID column automatically — choose it above.</div>
                ) : (
                  <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, overflow: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                      <thead>
                        <tr>{["uid", "name", "phone", "email"].map(f => <th key={f} style={thS}>{RESULTS_DIR_COL_LABELS[f]}</th>)}</tr>
                      </thead>
                      <tbody>
                        {preview.rows.slice(0, 5).map((r, i) => (
                          <tr key={i}>
                            {["uid", "name", "phone", "email"].map(f => (
                              <td key={f} style={{ border: `1px solid ${C.border}`, padding: "6px 10px", color: preview.cols[f] >= 0 ? C.text : C.muted }}>
                                {preview.cols[f] >= 0 ? (r[preview.cols[f]] || "—") : "—"}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div style={{ fontSize: 10.5, color: C.muted, padding: "6px 10px", background: C.surfaceAlt }}>First {Math.min(5, preview.rows.length)} rows — the full file (all {preview.headers.length} columns) is stored.</div>
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <Btn variant="secondary" onClick={() => setPreview(null)}>Choose Another File</Btn>
                  <Btn onClick={upload} disabled={preview.cols.uid < 0 || pv.unique === 0 || !preview.examName.trim() || !preview.examDate}>Upload {pv.unique} students</Btn>
                </div>
              </div>
            )}

            {status === "uploading" && (
              <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>
                <div style={{ marginBottom: 8, fontWeight: 600, color: C.text }}>Uploading…</div>
                Saving the results file, please wait.
              </div>
            )}

            {status && typeof status === "object" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {status.failed ? (
                  <div style={{ background: C.redLight, border: "1px solid #f0c0c8", borderRadius: 8, padding: "12px 16px", fontSize: 13, color: C.red }}>Upload failed: {status.failed}</div>
                ) : (
                  <div style={{ background: "#dcfce7", border: "1px solid #86efac", borderRadius: 8, padding: "12px 16px", fontSize: 13 }}>
                    <div style={{ fontWeight: 700, color: C.text, marginBottom: 6 }}>Upload complete</div>
                    <div style={{ color: C.muted, lineHeight: 1.8 }}>
                      <span style={{ color: C.green, fontWeight: 700 }}>{status.studentCount}</span> students saved
                      {status.backfilled > 0 && <> · filled in missing details for <span style={{ color: C.blue, fontWeight: 700 }}>{status.backfilled}</span> eligible students</>}
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <Btn variant="secondary" onClick={() => setStatus(null)}>Upload Another</Btn>
                  <Btn onClick={() => { setShowUpload(false); setStatus(null); }}>Done</Btn>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {viewing && (
        <Modal title={resultsFileLabel(viewing.file)} width={1200} onClose={() => setViewing(null)}>
          {!viewing.rows ? (
            <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>Loading…</div>
          ) : viewing.error ? (
            <div style={{ fontSize: 12, color: C.red }}>Couldn't load this file: {viewing.error}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ position: "relative", width: 320, maxWidth: "100%" }}>
                  <input value={viewSearch} onChange={e => { setViewSearch(e.target.value); setViewPage(1); }} placeholder="Search any column (UID, name, score…)" style={{ ...inputS, width: "100%", paddingRight: viewSearch ? 28 : 10 }} />
                  {viewSearch && (
                    <button onClick={() => { setViewSearch(""); setViewPage(1); }} title="Clear search" style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, padding: 2 }}>✕</button>
                  )}
                </div>
                <div style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 12, color: C.muted }}>
                  <span><strong style={{ color: C.text }}>{viewRows.length}</strong> {viewSearch.trim() ? "matching" : ""} rows</span>
                  <Btn variant="secondary" size="sm" onClick={() => download(viewing.file)}>Download CSV</Btn>
                </div>
              </div>
              <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, overflow: "auto", maxHeight: "60vh" }}>
                <table style={{ borderCollapse: "collapse", fontSize: 12 }}>
                  <thead>
                    <tr>{(viewing.file.headers || []).map((h, i) => <th key={i} style={{ ...thS, position: "sticky", top: 0 }}>{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {viewRows.slice((viewPage - 1) * VIEW_PAGE_SIZE, viewPage * VIEW_PAGE_SIZE).map((r, i) => (
                      <tr key={i}>
                        {r.map((v, j) => <td key={j} style={{ border: `1px solid ${C.border}`, padding: "6px 10px", whiteSpace: "nowrap", background: i % 2 === 0 ? "#fff" : C.surfaceAlt }}>{v}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {viewTotalPages > 1 && (
                <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                  <Btn variant="secondary" size="sm" onClick={() => setViewPage(p => Math.max(1, p - 1))} disabled={viewPage === 1}>Prev</Btn>
                  <span style={{ fontSize: 12, color: C.muted, display: "flex", alignItems: "center", padding: "0 8px" }}>Page {viewPage} of {viewTotalPages}</span>
                  <Btn variant="secondary" size="sm" onClick={() => setViewPage(p => Math.min(viewTotalPages, p + 1))} disabled={viewPage === viewTotalPages}>Next</Btn>
                </div>
              )}
            </div>
          )}
        </Modal>
      )}

      {editing && (
        <Modal title="Edit Exam Details" onClose={() => setEditing(null)} width={480}>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: 12, color: C.muted }}>File: {editing.file.fileName}</div>
            <datalist id="results-exam-names-edit">{examNameSuggestions.map(n => <option key={n} value={n} />)}</datalist>
            <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, display: "flex", flexDirection: "column", gap: 4 }}>
              Exam name
              <input list="results-exam-names-edit" value={editing.examName} onChange={e => setEditing(ed => ({ ...ed, examName: e.target.value }))} style={inputS} />
            </label>
            <label style={{ fontSize: 11, fontWeight: 700, color: C.muted, display: "flex", flexDirection: "column", gap: 4 }}>
              Exam date
              <input type="date" value={editing.examDate} onChange={e => setEditing(ed => ({ ...ed, examDate: e.target.value }))} style={inputS} />
            </label>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setEditing(null)}>Cancel</Btn>
              <Btn disabled={!editing.examName.trim() || !editing.examDate || busyId === "edit"} onClick={async () => {
                setBusyId("edit");
                try { await onUpdate(editing.file, { examName: editing.examName.trim(), examDate: editing.examDate }); setEditing(null); }
                catch (err) { alert(`Save failed: ${err.message || err}`); }
                finally { setBusyId(null); }
              }}>{busyId === "edit" ? "Saving…" : "Save"}</Btn>
            </div>
          </div>
        </Modal>
      )}

      {confirm && (
        <Modal title="Delete Results File" onClose={() => setConfirm(null)} width={460}>
          <div style={{ fontSize: 13, color: C.text, marginBottom: 20, lineHeight: 1.6 }}>
            Delete <strong>{resultsFileLabel(confirm)}</strong> ({confirm.studentCount ?? 0} students, file {confirm.fileName}), uploaded {fmtDateTimeShort(confirm.uploadedAt)}?<br /><br />
            It stops being used to fill in student details straight away (details already filled into eligibility stay). You can restore it from <strong>Deleted</strong> for {ELIG_UPLOAD_RETENTION_DAYS} days; after that it's permanently deleted.
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setConfirm(null)}>Cancel</Btn>
            <Btn variant="danger" onClick={async () => {
              try { await onDelete(confirm); } catch (err) { alert(`Delete failed: ${err.message || err}`); }
              setConfirm(null);
            }}>Delete</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Interview Eligibility ─────────────────────────────────────────────────────
// Program POCs upload who was eligible for each interview template, so the Interviews Overview
// can show a real funnel (eligible -> scheduled -> attempted -> cleared) instead of only counting
// whoever happened to get interviewed. One doc per student per template in interviewEligibility.

// Only eligible students are uploaded — being in the file is what makes a student eligible, so
// there's no status column. (Docs still store eligible: true; older docs may hold eligible: false
// from before the column was dropped, and are ignored everywhere.)
const ELIGIBILITY_CSV_HEADERS = ["Student UID", "Student Name", "Mobile Number", "Email ID", "Interview Template"];

// Accepts either the name shown on the Interviews page ("Bucket B — TR1", "IRP L1") or the Interview
// App's own templateName ("Academy Bucket B TR1", "IRP L1 Human Interview"), so a POC can use
// whichever they have. Compared with spacing/punctuation stripped, since "—" vs "-" is easy to mistype.
function templateSlotFromCsv(raw) {
  const direct = parseAcademySlot(raw);
  if (direct) return direct;
  const norm = (v) => (v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const n = norm(raw);
  if (!n) return null;
  const slot = INTERVIEW_STATS_SLOTS.find(sl => norm(sl.label) === n || norm(sl.slotKey) === n);
  return slot ? slot.slotKey : null;
}
function slotLabel(slotKey) {
  return INTERVIEW_STATS_SLOTS.find(sl => sl.slotKey === slotKey)?.label || slotKey;
}
function eligibilityDocId(studentId, slotKey) {
  return `${studentId}__${slotKey}`.replace(/[/:]/g, "_");
}
// The template's dummy rows use this UID prefix, so the preview can catch a template uploaded
// without replacing them.
const ELIGIBILITY_SAMPLE_PREFIX = "SAMPLE-";

// Downloads a CSV with a UTF-8 BOM, so Excel shows the "—" in template names like
// "Bucket B — TR1" correctly instead of garbling it.
function downloadRowsCsv(fileName, rows) {
  const csv = rows.map(r => r.map(c => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
  a.download = fileName;
  a.click();
}
function fileSlug(v) {
  return (v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// A deleted upload stays in Upload History → Deleted (restorable) for this long, then gets
// permanently deleted the next time an admin/POC opens the Results page (there's no scheduled
// job to do it at exactly 30 days).
const ELIG_UPLOAD_RETENTION_DAYS = 30;
const ELIG_UPLOAD_RETENTION_MS = ELIG_UPLOAD_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// Deletion is tracked per template inside an upload (deletedTemplates[partKey] = { deletedAt,
// deletedBy }), so one template's students can be removed from a mixed file on their own.
// Uploads deleted before that existed carry a whole-file deletedAt instead, which still counts
// as every template in it being deleted.
const uploadPartKey = (slotKey) => slotKey.replace(/[^A-Za-z0-9_]/g, "_");
function uploadPartDeletion(u, slotKey) {
  return u.deletedTemplates?.[uploadPartKey(slotKey)] || (u.deletedAt ? { deletedAt: u.deletedAt, deletedBy: u.deletedBy || "" } : null);
}
function uploadSlots(u) {
  const fromRows = [...new Set((u.rows || []).map(r => r.templateSlot))];
  return fromRows.length ? fromRows : (u.templateSlots || []);
}
function fmtDateTimeShort(iso) {
  return iso ? new Date(iso).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}

// One example row with the chosen interview's exact template name pre-filled. With no interview
// picked, it uses the first template just as an example. The UID keeps the SAMPLE- prefix so the
// preview rejects the row if it's uploaded without being replaced.
function downloadEligibilityTemplate(slotKey) {
  const label = slotLabel(slotKey || INTERVIEW_STATS_SLOTS[0].slotKey);
  const row = [`${ELIGIBILITY_SAMPLE_PREFIX}UID-001`, "Priya Sharma", "9876543210", "priya.sharma@example.com", label];
  downloadRowsCsv(`interview-eligibility-template-${slotKey ? fileSlug(label) : "example"}.csv`, [ELIGIBILITY_CSV_HEADERS, row]);
}

// Validates every row without writing anything, so the POC sees exactly what will be uploaded
// (and what's wrong) before confirming. Rows with an error are never uploaded.
function parseEligibilityPreview(text, existingIds) {
  const { rows } = parseCSV(text.replace(/^\uFEFF/, ""));
  const seen = new Map();
  return rows.map((row, i) => {
    const line = i + 2; // +1 for the header row, +1 for 1-based spreadsheet row numbers
    const studentId = getCol(row, "studentId");
    const rawTemplate = getCol(row, "interviewTemplate");
    const templateSlot = templateSlotFromCsv(rawTemplate);
    const errors = [];
    if (!studentId) errors.push("Student UID is missing");
    else if (studentId.toUpperCase().startsWith(ELIGIBILITY_SAMPLE_PREFIX)) errors.push("Sample row from the template — replace it with a real student");
    if (!rawTemplate) errors.push("Interview Template is missing");
    else if (!templateSlot) errors.push(`Unknown Interview Template "${rawTemplate}"`);
    const id = studentId && templateSlot ? eligibilityDocId(studentId, templateSlot) : null;
    if (id && errors.length === 0) {
      if (seen.has(id)) errors.push(`Duplicate of row ${seen.get(id)} (same student + template)`);
      else seen.set(id, line);
    }
    return {
      line, id, studentId, name: getCol(row, "name"), phone: getCol(row, "phone"), email: getCol(row, "email"),
      rawTemplate, templateSlot, errors,
      action: errors.length ? "error" : existingIds.has(id) ? "update" : "new",
    };
  });
}

// Cohorts tag eligible students by where they came from (e.g. "Bucket B carry-over" vs "Offline
// cleared – Oct 2026") so one template's interviews can be split by group. Names are compared
// ignoring case, spaces and punctuation, so "bucket-b carry over" can't sit beside "Bucket B
// carry-over" as a second cohort.
const cohortKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const NO_COHORT_LABEL = "No cohort";
function cohortLabel(cohorts, id) {
  if (!id) return NO_COHORT_LABEL;
  return (cohorts || []).find(c => c.id === id)?.name || "(deleted cohort)";
}

// Archived cohorts are hidden from the choices, except the one already selected so it still reads.
function CohortSelect({ cohorts, value, onChange, style, emptyLabel = NO_COHORT_LABEL, disabled }) {
  const shown = (cohorts || []).filter(c => !c.archived || c.id === value);
  return (
    <select value={value || ""} onChange={e => onChange(e.target.value || null)} disabled={disabled} style={{ ...inputS, ...style }}>
      <option value="">{emptyLabel}</option>
      {shown.map(c => <option key={c.id} value={c.id}>{c.name}{c.archived ? " (archived)" : ""}</option>)}
    </select>
  );
}

function ManageCohortsModal({ cohorts, eligibility, uploads, onAdd, onUpdate, onDelete, onClose }) {
  const [newName, setNewName] = useState("");
  const [editing, setEditing] = useState(null); // { id, name } | null
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const usage = (id) => (eligibility || []).filter(e => e.cohortId === id).length;
  const inUse = (id) => usage(id) > 0 || (uploads || []).some(u => u.cohortId === id);
  const clash = (name, exceptId) => (cohorts || []).find(c => c.id !== exceptId && cohortKey(c.name) === cohortKey(name));

  const run = async (fn) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (err) { console.error("cohort update failed:", err); setError(err.message || String(err)); }
    finally { setBusy(false); }
  };
  const add = () => {
    const name = newName.trim();
    if (!name) return;
    const dup = clash(name);
    if (dup) return setError(`"${dup.name}" already exists${dup.archived ? " (archived — unarchive it instead)" : ""}.`);
    run(async () => { await onAdd(name); setNewName(""); });
  };
  const saveRename = () => {
    const name = editing.name.trim();
    if (!name) return setError("Name can't be empty.");
    const dup = clash(name, editing.id);
    if (dup) return setError(`"${dup.name}" already exists.`);
    run(async () => { await onUpdate(editing.id, { name }); setEditing(null); });
  };

  const cell = { border: `1px solid ${C.border}`, padding: "8px 10px", fontSize: 12.5, verticalAlign: "middle" };
  const th = { ...cell, textAlign: "left", fontSize: 10, textTransform: "uppercase", letterSpacing: 0.6, color: C.muted };
  return (
    <Modal title="Manage Cohorts" onClose={onClose} width={640}>
      <div style={{ fontSize: 12, color: C.muted, marginBottom: 14, lineHeight: 1.6 }}>
        Cohorts group eligible students by where they came from, so a template's interviews and stats can be split by group. Renaming a cohort updates every student tagged with it. A cohort that's in use can only be archived — it's hidden from new choices but stays on its students.
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
        <input value={newName} onChange={e => { setNewName(e.target.value); setError(null); }} onKeyDown={e => e.key === "Enter" && add()} placeholder="New cohort name, e.g. Bucket B carry-over" style={{ ...inputS, flex: 1 }} />
        <Btn onClick={add} disabled={busy || !newName.trim()}>Add</Btn>
      </div>
      {error && <div style={{ fontSize: 12, color: C.red, marginBottom: 10 }}>{error}</div>}
      {(cohorts || []).length === 0 ? (
        <div style={{ fontSize: 12, color: C.muted, padding: "12px 0" }}>No cohorts yet — add the first one above.</div>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: C.surfaceAlt }}>
              <th style={th}>Cohort</th>
              <th style={{ ...th, width: 90 }}>Students</th>
              <th style={{ ...cell, width: "1px" }} />
            </tr>
          </thead>
          <tbody>
            {cohorts.map(c => (
              <tr key={c.id} style={{ opacity: c.archived ? 0.6 : 1 }}>
                <td style={cell}>
                  {editing?.id === c.id ? (
                    <input autoFocus value={editing.name} onChange={e => { setEditing({ ...editing, name: e.target.value }); setError(null); }} onKeyDown={e => { if (e.key === "Enter") saveRename(); if (e.key === "Escape") setEditing(null); }} style={inputS} />
                  ) : (
                    <span style={{ fontWeight: 700, color: C.text }}>{c.name}{c.archived && <span style={{ fontWeight: 400, color: C.muted }}> · archived</span>}</span>
                  )}
                </td>
                <td style={cell}>{usage(c.id)}</td>
                <td style={cell}>
                  <div style={{ display: "flex", gap: 6, whiteSpace: "nowrap" }}>
                    {editing?.id === c.id ? (<>
                      <Btn size="sm" onClick={saveRename} disabled={busy}>Save</Btn>
                      <Btn variant="secondary" size="sm" onClick={() => setEditing(null)}>Cancel</Btn>
                    </>) : (<>
                      <Btn variant="secondary" size="sm" onClick={() => { setEditing({ id: c.id, name: c.name }); setError(null); }}>Rename</Btn>
                      <Btn variant="secondary" size="sm" disabled={busy} onClick={() => run(() => onUpdate(c.id, { archived: !c.archived }))}>{c.archived ? "Unarchive" : "Archive"}</Btn>
                      {!inUse(c.id) && <Btn variant="danger" size="sm" disabled={busy} onClick={() => run(() => onDelete(c.id))}>Delete</Btn>}
                    </>)}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

// Sets one cohort on every student an upload put on the list. Students whose cohort was changed by
// hand keep theirs unless "also change" is ticked.
function SetUploadCohortModal({ upload, cohorts, eligibility, onSave, onClose }) {
  const [cohortId, setCohortId] = useState(upload.cohortId || null);
  const [overwriteManual, setOverwriteManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const live = (eligibility || []).filter(e => e.uploadId === upload.id);
  const manual = live.filter(e => e.cohortManual && (e.cohortId || null) !== (cohortId || null));
  const save = async () => {
    setBusy(true); setError(null);
    try { await onSave(upload, cohortId, { overwriteManual }); onClose(); }
    catch (err) { console.error("set upload cohort failed:", err); setError(err.message || String(err)); setBusy(false); }
  };
  return (
    <Modal title="Set cohort for upload" onClose={onClose} width={480}>
      <div style={{ fontSize: 13, color: C.text, marginBottom: 4, fontWeight: 700 }}>{upload.fileName || "—"}</div>
      <div style={{ fontSize: 12, color: C.muted, marginBottom: 14 }}>{live.length} student{live.length === 1 ? "" : "s"} currently on the list from this upload</div>
      <CohortSelect cohorts={cohorts} value={cohortId} onChange={setCohortId} />
      {manual.length > 0 && (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, color: C.text, marginTop: 12, lineHeight: 1.5, cursor: "pointer" }}>
          <input type="checkbox" checked={overwriteManual} onChange={e => setOverwriteManual(e.target.checked)} style={{ marginTop: 3 }} />
          <span>{manual.length} student{manual.length === 1 ? " has" : "s have"} a cohort set individually and won't be changed. Tick to change {manual.length === 1 ? "it" : "them"} too.</span>
        </label>
      )}
      {error && <div style={{ fontSize: 12, color: C.red, marginTop: 10 }}>{error}</div>}
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 20 }}>
        <Btn variant="secondary" onClick={onClose}>Cancel</Btn>
        <Btn onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</Btn>
      </div>
    </Modal>
  );
}

function ResultsPage({ results, onSaveResult, onUpdateResult, onDeleteResult, onSendToInterview, eligibility, eligibilityUploads, cohorts, onAddCohort, onUpdateCohort, onDeleteCohort, onSetUploadCohort, onSetStudentsCohort, onImportEligibility, onDeleteEligibility, onDeleteEligibilityUploadPart, onRestoreEligibilityUploadPart, onPurgeEligibilityUploadParts, resultsFiles, onUploadResultsFile, onUpdateResultsFile, onDeleteResultsFile, onRestoreResultsFile, onPurgeResultsFile, role }) {
  const [programTab, setProgramTab] = useState("eligibility");
  const [resultsPage, setResultsPage] = useState(1);
  const RESULTS_PAGE_SIZE = 10;
  const [showImportModal, setShowImportModal] = useState(false);
  const [importStatus, setImportStatus] = useState(null); // null | "importing" | { added, updated, errors }
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [eligTemplateFilter, setEligTemplateFilter] = useState("");
  const [eligSearch, setEligSearch] = useState("");
  const [eligView, setEligView] = useState("students"); // "students" | "uploads"
  const [eligTemplatePick, setEligTemplatePick] = useState("");
  const [eligPreview, setEligPreview] = useState(null); // { fileName, rows } from parseEligibilityPreview
  const [eligPreviewErrorsOnly, setEligPreviewErrorsOnly] = useState(false);
  const [restoringId, setRestoringId] = useState(null);
  const [showManageCohorts, setShowManageCohorts] = useState(false);
  const [cohortUpload, setCohortUpload] = useState(null); // upload whose cohort is being set
  const [eligImportCohort, setEligImportCohort] = useState(null);
  const [eligCohortFilter, setEligCohortFilter] = useState(""); // "" = all, "__none" = no cohort, else cohort id
  const [eligSelected, setEligSelected] = useState(new Set());
  const [bulkCohort, setBulkCohort] = useState(null);
  const [cohortSaving, setCohortSaving] = useState(false);
  const fileInputRef = useRef(null);

  // Permanently deletes uploads that have sat in Deleted past the retention window. Runs from
  // any admin/POC session that opens this page — there's no backend scheduler for it.
  const purgeRequested = useRef(new Set()); // so re-renders before the snapshot catches up don't re-send deletes
  useEffect(() => {
    if (!can(role, "results.write")) return;
    const cutoff = Date.now() - ELIG_UPLOAD_RETENTION_MS;
    for (const u of eligibilityUploads || []) {
      const expired = uploadSlots(u).filter(sl => {
        const d = uploadPartDeletion(u, sl);
        return d && Date.parse(d.deletedAt) < cutoff;
      });
      const reqKey = `${u.id}:${expired.join(",")}`;
      if (expired.length === 0 || purgeRequested.current.has(reqKey)) continue;
      purgeRequested.current.add(reqKey);
      onPurgeEligibilityUploadParts(u, expired).catch(err => console.error("purge failed:", err));
    }
  }, [eligibilityUploads, role, onPurgeEligibilityUploadParts]);

  // Online/Offline results tabs were removed from the UI on request (2026-10-15) — only Interview
  // Eligibility is shown. Their import/table code below is kept but unreachable; add them back here
  // to restore them.
  const PROGRAMS = [
    { id: "eligibility", label: "Interview Eligibility" },
    ...(can(role, "resultsDirectory.read") || can(role, "resultsDirectory.write") ? [{ id: "directory", label: "Results Directory" }] : []),
  ];
  const isEligTab = programTab === "eligibility";
  useEffect(() => { setResultsPage(1); setSelectedIds(new Set()); setEligSelected(new Set()); }, [programTab, eligTemplateFilter, eligSearch, eligCohortFilter]);

  const tabResults = isEligTab
    ? (eligibility || [])
        .filter(e => e.eligible !== false && (!eligTemplateFilter || e.templateSlot === eligTemplateFilter))
        .filter(e => !eligCohortFilter || (eligCohortFilter === "__none" ? !e.cohortId : e.cohortId === eligCohortFilter))
        .filter(e => {
          const q = eligSearch.trim().toLowerCase();
          return !q || [e.name, e.studentId, e.email, e.phone].some(v => (v || "").toLowerCase().includes(q));
        })
        .sort((a, b) => (b.importedAt || "").localeCompare(a.importedAt || "") || (a.name || "").localeCompare(b.name || ""))
    : (results || [])
        .filter(r => (r.program || "online") === programTab)
        .sort((a, b) => (b.importedAt || "").localeCompare(a.importedAt || ""));

  const downloadTemplate = () => {
    if (isEligTab) return downloadEligibilityTemplate(eligTemplateFilter);
    const headers = programTab === "online" ? ONLINE_CSV_HEADERS : OFFLINE_CSV_HEADERS;
    const csv = [headers].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `results-template-${programTab}.csv`;
    a.click();
  };

  const previewEligibilityCSV = async (file) => {
    try {
      const parsed = parseEligibilityPreview(await file.text(), new Set((eligibility || []).map(e => e.id)));
      setImportStatus("checking");
      let lookup = null, lookupError = null;
      try { lookup = await loadDirectoryLookup(resultsFiles); } catch (err) { console.error("results directory lookup failed:", err); lookupError = err.message || String(err); }
      const rows = enrichEligibilityRows(parsed, lookup);
      setEligPreview({ fileName: file.name, rows, lookupError });
      setEligPreviewErrorsOnly(false);
      setImportStatus("preview");
    } catch (err) {
      console.error("eligibility parse failed:", err);
      setImportStatus({ added: 0, updated: 0, errors: 1, failed: `Couldn't read this file: ${err.message || err}` });
    }
  };

  const confirmEligibilityUpload = async () => {
    const valid = eligPreview.rows.filter(r => r.action !== "error");
    const errors = eligPreview.rows.length - valid.length;
    setImportStatus("importing");
    try {
      await onImportEligibility(
        valid.map(r => ({ id: r.id, data: { studentId: r.studentId, name: r.name || "", phone: r.phone || "", email: r.email || "", templateSlot: r.templateSlot, eligible: true } })),
        { fileName: eligPreview.fileName, cohortId: eligImportCohort },
      );
      const updated = valid.filter(r => r.action === "update").length;
      setImportStatus({ added: valid.length - updated, updated, errors });
      setEligPreview(null);
    } catch (err) {
      console.error("eligibility import failed:", err);
      setImportStatus({ added: 0, updated: 0, errors: 1, failed: err.message || "Upload failed" });
    }
  };

  // Downloads one template's students from an upload.
  const exportEligibilityUpload = (u, slotKey) => {
    const rows = (u.rows || [])
      .filter(r => r.templateSlot === slotKey)
      .map(r => {
        // Details filled in later from the Results Directory live on the eligibility doc, not in
        // this upload's snapshot — use them where the snapshot is blank.
        const live = (eligibility || []).find(e => e.id === eligibilityDocId(r.studentId, r.templateSlot) && e.uploadId === u.id) || {};
        return [r.studentId, r.name || live.name || "", r.phone || live.phone || "", r.email || live.email || "", slotLabel(r.templateSlot)];
      });
    const part = slotKey ? `-${fileSlug(slotLabel(slotKey))}` : "";
    downloadRowsCsv(`interview-eligibility-upload-${(u.uploadedAt || "").slice(0, 10)}-${fileSlug(u.fileName || u.id)}${part}.csv`, [ELIGIBILITY_CSV_HEADERS, ...rows]);
  };

  const importCSV = async (file) => {
    if (isEligTab) return previewEligibilityCSV(file);
    setImportStatus("importing");
    try {
      const text = await file.text();
      const { rows } = parseCSV(text);
      let added = 0, updated = 0, errors = 0;
      for (const row of rows) {
        const studentId = getCol(row, "studentId");
        const examName = getCol(row, "examName");
        if (!studentId || !examName) { errors++; continue; }
        const data = programTab === "online"
          ? {
              studentId,
              name: getCol(row, "name"),
              phone: getCol(row, "phone"),
              email: getCol(row, "email"),
              examName,
              program: "online",
              attemptStartAt: getCol(row, "attemptStartAt"),
              scoreCoding: getCol(row, "scoreCoding"),
              scoreAptitude: getCol(row, "scoreAptitude"),
              scoreTechnical: getCol(row, "scoreTechnical"),
              overallScore: getCol(row, "overallScore"),
              reportLink: getCol(row, "reportLink"),
              clearanceStatus: getCol(row, "clearanceStatus"),
            }
          : {
              studentId,
              name: getCol(row, "name"),
              phone: getCol(row, "phone"),
              email: getCol(row, "email"),
              examName,
              program: "offline",
              score: getCol(row, "score"),
              status: getCol(row, "status"),
              bucket: normalizeBucket(getCol(row, "bucket")),
            };
        try {
          const existing = (results || []).find(r => r.studentId === studentId && r.examName === examName);
          if (existing) { await onUpdateResult(existing.id, data); updated++; }
          else { await onSaveResult(data); added++; }
        } catch { errors++; }
      }
      setImportStatus({ added, updated, errors });
    } catch {
      setImportStatus({ added: 0, updated: 0, errors: 1 });
    }
  };

  const toggleSelect = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const sendSelected = async () => {
    setSending(true);
    setSendError(null);
    try {
      const students = tabResults
        .filter(r => selectedIds.has(r.id))
        .map(r => ({ resultId: r.id, studentId: r.studentId, name: r.name, phone: r.phone || "", email: r.email || "", examId: r.id, examName: r.examName, program: r.program, score: r.score, bucket: r.bucket || "" }));
      await onSendToInterview(students);
      setSelectedIds(new Set());
    } catch (err) {
      setSendError(err.message);
    } finally {
      setSending(false);
    }
  };

  const interviewStatusBadge = (status) => {
    if (status === "sent") return <Badge color="blue">Sent</Badge>;
    if (status === "completed") return <Badge color="green">Completed</Badge>;
    return <Badge color="gray">Not Sent</Badge>;
  };

  const thBase = { fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", border: `1px solid ${C.border}`, whiteSpace: "nowrap", padding: "6px 12px", textAlign: "left", color: C.muted };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 24 }}>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Results</h1>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {selectedIds.size > 0 && (
            <Btn variant="blue" onClick={sendSelected} disabled={sending}>
              {sending ? "Sending…" : `Send to Interview (${selectedIds.size})`}
            </Btn>
          )}
          {isEligTab && can(role, "results.write") && (
            <>
              <button onClick={() => setShowManageCohorts(true)} title="Add, rename or archive cohorts" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit" }}>
                Manage Cohorts
              </button>
              <button onClick={downloadTemplate} title="Download CSV template" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2v8M5 7l3 3 3-3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Template
              </button>
              <button onClick={() => { setImportStatus(null); setEligPreview(null); setEligTemplatePick(eligTemplateFilter); setEligImportCohort(null); setShowImportModal(true); }} title="Import CSV" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 9, padding: "8px 14px", fontSize: 12, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 10V2M5 5l3-3 3 3M3 12h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Import CSV
              </button>
            </>
          )}
        </div>
      </div>

      {sendError && (
        <div style={{ marginBottom: 16, fontSize: 12, color: C.red, background: C.redLight, border: "1px solid #fca5a5", borderRadius: 7, padding: "10px 14px" }}>{sendError}</div>
      )}

      <div style={{ display: "flex", gap: 2, marginBottom: 24, borderBottom: `2px solid ${C.border}` }}>
        {PROGRAMS.map(p => (
          <button key={p.id} onClick={() => setProgramTab(p.id)} style={{ background: "none", border: "none", borderBottom: `2px solid ${programTab === p.id ? C.accent : "transparent"}`, marginBottom: -2, padding: "8px 20px", fontSize: 13, fontWeight: 700, cursor: "pointer", color: programTab === p.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s" }}>{p.label}</button>
        ))}
      </div>

      {programTab === "directory" ? (
        <ResultsDirectoryTab files={resultsFiles || []} role={role} onUpload={onUploadResultsFile} onUpdate={onUpdateResultsFile} onDelete={onDeleteResultsFile} onRestore={onRestoreResultsFile} onPurge={onPurgeResultsFile} />
      ) : isEligTab ? (() => {
        const all = eligibility || [];
        const totalPages = Math.max(1, Math.ceil(tabResults.length / RESULTS_PAGE_SIZE));
        const pageRows = tabResults.slice((resultsPage - 1) * RESULTS_PAGE_SIZE, resultsPage * RESULTS_PAGE_SIZE);
        const uploads = [...(eligibilityUploads || [])].sort((a, b) => (b.uploadedAt || "").localeCompare(a.uploadedAt || ""));
        const activeUploads = uploads.filter(u => uploadSlots(u).some(sl => !uploadPartDeletion(u, sl)));
        const viewToggle = (
          <div style={{ display: "inline-flex", border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden", marginBottom: 14 }}>
            {[{ id: "students", label: "Students" }, { id: "uploads", label: `Upload History (${activeUploads.length})` }].map(v => (
              <button key={v.id} onClick={() => setEligView(v.id)} style={{ background: eligView === v.id ? C.accent : C.surface, color: eligView === v.id ? "#fff" : C.text, border: "none", padding: "7px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>{v.label}</button>
            ))}
          </div>
        );
        // Template dropdown shared by both views (Students and Upload History).
        const templateFilterSelect = (
          <select value={eligTemplateFilter} onChange={e => setEligTemplateFilter(e.target.value)} style={{ ...inputS, width: 280 }}>
            <option value="">All interview templates</option>
            {INTERVIEW_STATS_SLOTS.map(sl => (
              <option key={sl.slotKey} value={sl.slotKey}>{sl.label} ({all.filter(e => e.templateSlot === sl.slotKey && e.eligible !== false).length} eligible)</option>
            ))}
          </select>
        );
        if (eligView === "uploads") {
          const canWrite = can(role, "results.write");
          // One line per template inside each upload (a mixed-template file shows several), with the
          // upload-level cells spanning them. Templates are deleted/restored one at a time, so the
          // same upload can show active templates above and deleted ones in the Deleted section.
          const templateParts = (u, wantDeleted) => {
            const counts = new Map();
            for (const r of u.rows || []) counts.set(r.templateSlot, (counts.get(r.templateSlot) || 0) + 1);
            if (counts.size === 0) (u.templateSlots || []).forEach(sl => counts.set(sl, null));
            return [...counts.entries()]
              .map(([slotKey, count]) => ({ slotKey, count, deletion: uploadPartDeletion(u, slotKey) }))
              .filter(pt => !!pt.deletion === wantDeleted && (!eligTemplateFilter || pt.slotKey === eligTemplateFilter))
              .sort((a, b) => slotLabel(a.slotKey).localeCompare(slotLabel(b.slotKey)));
          };
          const shownActive = uploads.map(u => ({ u, parts: templateParts(u, false) })).filter(x => x.parts.length > 0);
          const shownDeleted = uploads.map(u => ({ u, parts: templateParts(u, true) })).filter(x => x.parts.length > 0)
            .sort((a, b) => (b.parts[0].deletion.deletedAt || "").localeCompare(a.parts[0].deletion.deletedAt || ""));
          const deletedPartCount = shownDeleted.reduce((n, x) => n + x.parts.length, 0);
          const uploadTable = (list, deleted) => (
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: C.surfaceAlt }}>
                    <th style={thBase}>Uploaded On</th>
                    <th style={thBase}>File</th>
                    <th style={thBase}>Uploaded By</th>
                    <th style={thBase}>Cohort</th>
                    <th style={thBase}>Interview Template</th>
                    <th style={thBase}>Eligible Students</th>
                    {deleted && <th style={thBase}>Deleted</th>}
                    <th style={{ ...thBase, width: "1px" }} />
                  </tr>
                </thead>
                <tbody>
                  {list.map(({ u, parts }, i) => {
                    const cell = { verticalAlign: "middle", background: i % 2 === 0 ? "#fff" : C.surfaceAlt, border: `1px solid ${C.border}`, padding: "8px 12px", color: deleted ? C.muted : C.text };
                    const span = parts.length;
                    const allSlots = uploadSlots(u);
                    return parts.map((pt, j) => {
                      const partId = `${u.id}:${pt.slotKey}`;
                      const daysLeft = deleted ? Math.max(0, Math.ceil((Date.parse(pt.deletion.deletedAt) + ELIG_UPLOAD_RETENTION_MS - Date.now()) / 86400000)) : 0;
                      return (
                        <tr key={partId}>
                          {j === 0 && (<>
                            <td rowSpan={span} style={{ ...cell, whiteSpace: "nowrap" }}>{fmtDateTimeShort(u.uploadedAt)}</td>
                            <td rowSpan={span} style={cell}>
                              <div>{u.fileName || "—"}</div>
                              {allSlots.length > 1 && (
                                <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>
                                  {allSlots.length} templates in this file
                                </div>
                              )}
                            </td>
                            <td rowSpan={span} style={cell}>{u.uploadedBy || "—"}</td>
                            <td rowSpan={span} style={cell}>
                              <div style={{ color: u.cohortId ? C.text : C.muted, fontWeight: u.cohortId ? 700 : 400 }}>{cohortLabel(cohorts, u.cohortId)}</div>
                              {canWrite && !deleted && (
                                <button onClick={() => setCohortUpload(u)} style={{ background: "none", border: "none", padding: 0, marginTop: 2, fontSize: 11, fontWeight: 700, color: C.accent, cursor: "pointer", fontFamily: "inherit" }}>Set cohort</button>
                              )}
                            </td>
                          </>)}
                          <td style={cell}>{slotLabel(pt.slotKey)}</td>
                          <td style={{ ...cell, whiteSpace: "nowrap" }}>{pt.count === null ? "—" : <><strong>{pt.count}</strong> students</>}</td>
                          {deleted && (
                            <td style={cell}>
                              <div style={{ whiteSpace: "nowrap" }}>{fmtDateTimeShort(pt.deletion.deletedAt)}</div>
                              <div style={{ fontSize: 11 }}>by {pt.deletion.deletedBy || "—"}</div>
                              <div style={{ fontSize: 11, color: C.red, fontWeight: 700 }}>{daysLeft} day{daysLeft === 1 ? "" : "s"} left</div>
                            </td>
                          )}
                          <td style={cell}>
                            <div style={{ display: "flex", gap: 6 }}>
                              <Btn variant="secondary" size="sm" onClick={() => exportEligibilityUpload(u, pt.slotKey)}>Download CSV</Btn>
                              {canWrite && !deleted && <Btn variant="danger" size="sm" onClick={() => setConfirmDelete({ ...u, _kind: "upload", _slotKey: pt.slotKey, _count: pt.count })}>Delete</Btn>}
                              {canWrite && deleted && (
                                <Btn size="sm" disabled={restoringId === partId} onClick={async () => {
                                  setRestoringId(partId);
                                  try { await onRestoreEligibilityUploadPart(u, pt.slotKey); } catch (err) { console.error("restore failed:", err); alert(`Restore failed: ${err.message || err}`); }
                                  finally { setRestoringId(null); }
                                }}>{restoringId === partId ? "Restoring…" : "Restore"}</Btn>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    });
                  })}
                </tbody>
              </table>
            </div>
          );
          return (<>
            {viewToggle}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
              {templateFilterSelect}
              <div style={{ fontSize: 12, color: C.muted }}>
                <strong style={{ color: C.text }}>{shownActive.length}</strong> upload{shownActive.length === 1 ? "" : "s"}{eligTemplateFilter ? ` with ${slotLabel(eligTemplateFilter)}` : ""}
              </div>
            </div>
            {shownActive.length === 0
              ? (uploads.length === 0
                  ? <EmptyState icon="🗂️" title="No uploads yet" sub="Every eligibility CSV you upload is listed here with its date, and can be downloaded again." />
                  : <EmptyState icon="🔍" title="No uploads to show" sub={eligTemplateFilter ? `No active uploads contain ${slotLabel(eligTemplateFilter)} students.` : "All uploads have been deleted — see Deleted below."} />)
              : uploadTable(shownActive, false)}
            {shownDeleted.length > 0 && (
              <div style={{ marginTop: 24 }}>
                <div style={{ fontSize: 13, fontWeight: 800, color: C.text }}>Deleted ({deletedPartCount})</div>
                <div style={{ fontSize: 12, color: C.muted, margin: "2px 0 10px" }}>
                  Each template is restorable for {ELIG_UPLOAD_RETENTION_DAYS} days after it was deleted, then permanently deleted. Restoring puts its students back on the eligibility list.
                </div>
                {uploadTable(shownDeleted, true)}
              </div>
            )}
          </>);
        }
        return (<>
          {viewToggle}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", flex: 1 }}>
            <div style={{ position: "relative", width: 280, maxWidth: "100%" }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }}><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              <input value={eligSearch} onChange={e => setEligSearch(e.target.value)} placeholder="Search name, UID, email or mobile" style={{ ...inputS, paddingLeft: 30, paddingRight: eligSearch ? 28 : 10 }} />
              {eligSearch && (
                <button onClick={() => setEligSearch("")} title="Clear search" style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, padding: 2 }}>✕</button>
              )}
            </div>
            {templateFilterSelect}
            <select value={eligCohortFilter} onChange={e => setEligCohortFilter(e.target.value)} style={{ ...inputS, width: 220 }}>
              <option value="">All cohorts</option>
              <option value="__none">{NO_COHORT_LABEL}</option>
              {(cohorts || []).map(c => <option key={c.id} value={c.id}>{c.name}{c.archived ? " (archived)" : ""}</option>)}
            </select>
            </div>
            <div style={{ fontSize: 12, color: C.muted }}>
              <strong style={{ color: C.text }}>{tabResults.length}</strong> {eligSearch.trim() ? "matching" : "eligible"} students
            </div>
          </div>
          {tabResults.length === 0 ? (
            eligSearch.trim()
              ? <EmptyState icon="🔍" title="No matching students" sub={`No eligible student matches "${eligSearch.trim()}"${eligTemplateFilter ? ` for ${slotLabel(eligTemplateFilter)}` : ""}.`} />
              : <EmptyState icon="🎯" title="No eligibility uploaded yet" sub="Upload a CSV of which students are eligible for each interview template — it feeds the funnel on the Interviews Overview." />
          ) : (<>
            {eligSelected.size > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12, fontSize: 12, color: C.accentDark, background: C.accentLight, border: `1px solid ${C.accent}`, borderRadius: 7, padding: "8px 12px" }}>
                <strong>{eligSelected.size} selected</strong>
                <span>Set cohort to</span>
                <CohortSelect cohorts={cohorts} value={bulkCohort} onChange={setBulkCohort} style={{ width: 220 }} />
                <Btn size="sm" disabled={cohortSaving} onClick={async () => {
                  setCohortSaving(true);
                  try { await onSetStudentsCohort([...eligSelected], bulkCohort); setEligSelected(new Set()); }
                  catch (err) { console.error("set cohort failed:", err); alert(`Couldn't set cohort: ${err.message || err}`); }
                  finally { setCohortSaving(false); }
                }}>{cohortSaving ? "Saving…" : "Apply"}</Btn>
                <button onClick={() => setEligSelected(new Set())} style={{ marginLeft: "auto", background: "none", border: "none", color: C.muted, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>Clear selection</button>
              </div>
            )}
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: C.surfaceAlt }}>
                    {can(role, "results.write") && (
                      <th style={{ ...thBase, width: "1px" }}>
                        <input type="checkbox" title="Select all on this page"
                          checked={pageRows.length > 0 && pageRows.every(e => eligSelected.has(e.id))}
                          onChange={ev => setEligSelected(prev => { const next = new Set(prev); pageRows.forEach(e => (ev.target.checked ? next.add(e.id) : next.delete(e.id))); return next; })} />
                      </th>
                    )}
                    <th style={thBase}>Student</th>
                    <th style={thBase}>Interview Template</th>
                    <th style={thBase}>Cohort</th>
                    <th style={thBase}>Uploaded</th>
                    {can(role, "results.write") && <th style={{ ...thBase, width: "1px" }} />}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((e, i) => {
                    const cell = { verticalAlign: "middle", background: i % 2 === 0 ? "#fff" : C.surfaceAlt, border: `1px solid ${C.border}`, padding: "8px 12px" };
                    return (
                      <tr key={e.id}>
                        {can(role, "results.write") && (
                          <td style={cell}>
                            <input type="checkbox" checked={eligSelected.has(e.id)} onChange={() => setEligSelected(prev => { const next = new Set(prev); if (next.has(e.id)) next.delete(e.id); else next.add(e.id); return next; })} />
                          </td>
                        )}
                        <td style={cell}>
                          <div style={{ fontWeight: 700, color: C.text }}>{e.name || "—"}</div>
                          <div style={{ fontSize: 11, color: C.muted }}>{e.studentId}</div>
                          {missingPiFields(e).length > 0 && <div style={{ fontSize: 11, color: C.red, fontWeight: 700, marginTop: 2 }}>⚠️ Missing: {missingPiFields(e).join(", ")}</div>}
                        </td>
                        <td style={cell}>{slotLabel(e.templateSlot)}</td>
                        <td style={cell}>
                          {can(role, "results.write")
                            ? <CohortSelect cohorts={cohorts} value={e.cohortId} style={{ width: 200, padding: "5px 8px", fontSize: 12 }} onChange={id => onSetStudentsCohort([e.id], id).catch(err => { console.error("set cohort failed:", err); alert(`Couldn't set cohort: ${err.message || err}`); })} />
                            : <span style={{ color: e.cohortId ? C.text : C.muted }}>{cohortLabel(cohorts, e.cohortId)}</span>}
                          {e.cohortManual && <div style={{ fontSize: 10.5, color: C.muted, marginTop: 2 }} title="Changed for this student only — re-tagging their upload won't change it">set individually</div>}
                        </td>
                        <td style={cell}>{e.importedAt ? fmtDate(e.importedAt.slice(0, 10)) : "—"}</td>
                        {can(role, "results.write") && (
                          <td style={cell}>
                            <button onClick={() => setConfirmDelete({ ...e, _kind: "eligibility" })} title="Delete" style={{ background: "none", border: "none", cursor: "pointer", padding: 4, display: "flex", color: C.muted }}>
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>)}
          {totalPages > 1 && (
            <div style={{ display: "flex", justifyContent: "center", gap: 8, marginTop: 16 }}>
              <Btn variant="secondary" size="sm" onClick={() => setResultsPage(p => Math.max(1, p - 1))} disabled={resultsPage === 1}>Prev</Btn>
              <span style={{ fontSize: 12, color: C.muted, display: "flex", alignItems: "center", padding: "0 8px" }}>Page {resultsPage} of {totalPages}</span>
              <Btn variant="secondary" size="sm" onClick={() => setResultsPage(p => Math.min(totalPages, p + 1))} disabled={resultsPage === totalPages}>Next</Btn>
            </div>
          )}
        </>);
      })() : tabResults.length === 0 ? (
        <EmptyState icon="🏆" title="No results yet" sub="Import results from the Looker Studio dashboard export to get started." />
      ) : (() => {
        const totalPages = Math.ceil(tabResults.length / RESULTS_PAGE_SIZE);
        const pageRows = tabResults.slice((resultsPage - 1) * RESULTS_PAGE_SIZE, resultsPage * RESULTS_PAGE_SIZE);
        return (<>
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                {programTab === "offline" && <th style={{ ...thBase, width: "1px" }} />}
                <th style={thBase}>Student</th>
                <th style={thBase}>Exam</th>
                {programTab === "online" ? (
                  <>
                    <th style={thBase}>Attempt Start</th>
                    <th style={thBase}>Problem Solving Coding</th>
                    <th style={thBase}>Aptitude &amp; Verbal MCQs</th>
                    <th style={thBase}>Technical MCQs</th>
                    <th style={thBase}>Overall Score</th>
                    <th style={thBase}>Report</th>
                    <th style={thBase}>Clearance Status</th>
                  </>
                ) : (
                  <>
                    <th style={thBase}>Score</th>
                    <th style={thBase}>Status</th>
                    <th style={thBase}>Bucket</th>
                    <th style={thBase}>Interview</th>
                  </>
                )}
                {can(role, "results.write") && <th style={{ ...thBase, width: "1px" }} />}
              </tr>
            </thead>
            <tbody>
              {pageRows.map((r, i) => {
                const bg = i % 2 === 0 ? "#fff" : C.surfaceAlt;
                const cell = { verticalAlign: "middle", background: bg, border: `1px solid ${C.border}`, padding: "8px 12px" };
                const canSelect = programTab === "offline" && !!r.bucket && r.interviewStatus !== "sent" && r.interviewStatus !== "completed";
                return (
                  <tr key={r.id}>
                    {programTab === "offline" && (
                      <td style={cell}>
                        {canSelect && can(role, "results.write") && (
                          <input type="checkbox" checked={selectedIds.has(r.id)} onChange={() => toggleSelect(r.id)} />
                        )}
                      </td>
                    )}
                    <td style={cell}>
                      <div style={{ fontWeight: 700, color: C.text }}>{r.name || "—"}</div>
                      <div style={{ fontSize: 11, color: C.muted }}>{r.studentId}</div>
                    </td>
                    <td style={cell}>{r.examName}</td>
                    {programTab === "online" ? (
                      <>
                        <td style={cell}>{r.attemptStartAt || "—"}</td>
                        <td style={cell}>{r.scoreCoding || "—"}</td>
                        <td style={cell}>{r.scoreAptitude || "—"}</td>
                        <td style={cell}>{r.scoreTechnical || "—"}</td>
                        <td style={cell}>{r.overallScore || "—"}</td>
                        <td style={cell}>
                          {r.reportLink
                            ? <a href={r.reportLink} target="_blank" rel="noopener noreferrer" style={{ color: C.blue, fontWeight: 600 }}>View</a>
                            : "—"}
                        </td>
                        <td style={cell}>{clearanceBadge(r.clearanceStatus)}</td>
                      </>
                    ) : (
                      <>
                        <td style={cell}>{r.score || "—"}</td>
                        <td style={cell}>{r.status || "—"}</td>
                        <td style={cell}>{r.bucket ? <Badge color="blue">Bucket {r.bucket}</Badge> : <Badge color="gray">—</Badge>}</td>
                        <td style={cell}>{interviewStatusBadge(r.interviewStatus)}</td>
                      </>
                    )}
                    {can(role, "results.write") && (
                      <td style={cell}>
                        <button onClick={() => setConfirmDelete(r)} title="Delete" style={{ background: "none", border: "none", cursor: "pointer", padding: 4, display: "flex", color: C.muted }}>
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div style={{ display: "flex", justifyContent: "center", gap: 8, marginTop: 16 }}>
            <Btn variant="secondary" size="sm" onClick={() => setResultsPage(p => Math.max(1, p - 1))} disabled={resultsPage === 1}>Prev</Btn>
            <span style={{ fontSize: 12, color: C.muted, display: "flex", alignItems: "center", padding: "0 8px" }}>Page {resultsPage} of {totalPages}</span>
            <Btn variant="secondary" size="sm" onClick={() => setResultsPage(p => Math.min(totalPages, p + 1))} disabled={resultsPage === totalPages}>Next</Btn>
          </div>
        )}
        </>);
      })()}

      {showImportModal && (
        <Modal title={isEligTab ? "Import Interview Eligibility from CSV" : "Import Results from CSV"} width={isEligTab ? 820 : undefined} onClose={() => { setShowImportModal(false); setImportStatus(null); setEligPreview(null); }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {isEligTab ? (
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", fontSize: 12, color: C.muted, lineHeight: 1.7 }}>
              <div style={{ fontWeight: 700, color: C.text, marginBottom: 4 }}>How it works</div>
              1. Pick the interview and download its template. It has one example row with the exact <strong>Interview Template</strong> name already filled in — replace it with your real students (the example row is rejected if uploaded as-is).<br />
              <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "6px 0 8px", flexWrap: "wrap" }}>
                <select value={eligTemplatePick} onChange={e => setEligTemplatePick(e.target.value)} style={{ ...inputS, width: 260 }}>
                  <option value="">All interview templates</option>
                  {INTERVIEW_STATS_SLOTS.map(sl => <option key={sl.slotKey} value={sl.slotKey}>{sl.label}</option>)}
                </select>
                <Btn variant="secondary" size="sm" onClick={() => downloadEligibilityTemplate(eligTemplatePick)}>Download Template</Btn>
              </div>
              2. Add only the students who are eligible — one row per student per interview template. Anyone in the file is marked eligible.<br />
              3. Choose the file — you'll see a preview with any errors before anything is uploaded. Rows with errors are skipped; a student + template pair that's already uploaded is just refreshed. To remove a student uploaded by mistake, delete their row on this tab.<br />
              Students are matched to interviews by <strong>Student UID</strong>, so it must be the same UID the Interview Coordinator App has.
            </div>
            ) : (
            <div style={{ background: C.surfaceAlt, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", fontSize: 12, color: C.muted, lineHeight: 1.7 }}>
              <div style={{ fontWeight: 700, color: C.text, marginBottom: 4 }}>How it works</div>
              1. Click <strong>Template</strong> to download the expected CSV column headers for the {programTab === "online" ? "Online" : "Offline"} tab.<br />
              2. Export the results from the Academy Data Studio dashboard and match these columns. {programTab === "online"
                ? <>Online rows carry section-wise scores (Problem Solving Coding, Aptitude &amp; Verbal MCQs, Technical MCQs), Overall Score, Report Link, and Clearance Status — which marks progression to the Offline assessment.</>
                : <>Offline rows carry Score, Status, and Bucket (A/B/C) — Bucket is what gets shared with the Interview Coordinator App.</>}<br />
              3. Upload the CSV here — existing rows (matched by Student ID/UID + Exam) are updated, new ones are created.<br />
              Phone Number and Email ID are captured but never shown in this app — they're PII, stored only to pass along to the Interview Coordinator App when a student is sent to interview.
            </div>
            )}

            {importStatus === null && (
              <>
                <input ref={fileInputRef} type="file" accept=".csv,text/csv" style={{ display: "none" }}
                  onChange={e => { if (e.target.files[0]) importCSV(e.target.files[0]); e.target.value = ""; }} />
                <div
                  onClick={() => fileInputRef.current?.click()}
                  style={{ border: `2px dashed ${C.border}`, borderRadius: 10, padding: "32px 20px", textAlign: "center", cursor: "pointer", color: C.muted, fontSize: 13, transition: "border-color 0.15s" }}
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) importCSV(f); }}
                >
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 8 }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  <div style={{ fontWeight: 600, color: C.text, marginBottom: 4 }}>Drop CSV here or click to browse</div>
                  <div style={{ fontSize: 11 }}>Only .csv files are accepted</div>
                </div>
              </>
            )}

            {importStatus === "preview" && eligPreview && (() => {
              const errorRows = eligPreview.rows.filter(r => r.action === "error");
              const validRows = eligPreview.rows.filter(r => r.action !== "error");
              const shown = eligPreviewErrorsOnly ? errorRows : eligPreview.rows;
              const pth = { ...thBase, position: "sticky", top: 0, zIndex: 1, background: C.surfaceAlt };
              // For "update" rows: the student+template already has a live record — show which
              // upload it came from and old → new for each field this upload will overwrite.
              const liveById = new Map((eligibility || []).map(e => [e.id, e]));
              const uploadById = new Map((eligibilityUploads || []).map(u => [u.id, u]));
              const changesFor = (r) => {
                const old = liveById.get(r.id);
                if (!old) return [];
                const same = (k, a, b) => k === "email" ? a.toLowerCase() === b.toLowerCase() : a === b;
                return [["Name", "name"], ["Phone", "phone"], ["Email", "email"]]
                  .map(([label, k]) => ({ label, k, from: String(old[k] ?? "").trim(), to: String(r[k] ?? "").trim() }))
                  .filter(c => !same(c.k, c.from, c.to));
              };
              const updateRows = validRows.filter(r => r.action === "update");
              const changedCount = updateRows.filter(r => changesFor(r).length > 0).length;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: C.muted }}>
                    <div>
                      <strong style={{ color: C.text }}>{eligPreview.fileName}</strong> · {eligPreview.rows.length} rows ·{" "}
                      <span style={{ color: C.green, fontWeight: 700 }}>{validRows.filter(r => r.action === "new").length} new</span> ·{" "}
                      <span style={{ color: C.blue, fontWeight: 700 }}>{updateRows.length} update</span>
                      {updateRows.length > 0 && <> ({changedCount} with changed details, {updateRows.length - changedCount} identical)</>} ·{" "}
                      <span style={{ color: errorRows.length ? C.red : C.muted, fontWeight: 700 }}>{errorRows.length} with errors</span>
                      {validRows.some(r => r.detailsFrom === "directory" || r.detailsFrom === "mixed") && <> · {validRows.filter(r => r.detailsFrom === "directory" || r.detailsFrom === "mixed").length} filled from Results Directory</>}
                      {validRows.some(r => r.missing?.length) && <> · <span style={{ color: C.yellow, fontWeight: 700 }}>{validRows.filter(r => r.missing?.length).length} missing details</span></>}
                      {eligPreview.lookupError && <div style={{ color: C.red, marginTop: 4 }}>Couldn't check the Results Directory ({eligPreview.lookupError}) — details weren't filled in.</div>}
                    </div>
                    {errorRows.length > 0 && (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                        <input type="checkbox" checked={eligPreviewErrorsOnly} onChange={e => setEligPreviewErrorsOnly(e.target.checked)} /> Show errors only
                      </label>
                    )}
                  </div>
                  {eligPreview.rows.length === 0 ? (
                    <div style={{ fontSize: 12, color: C.red }}>No rows found in this file — check it has the template's header row and at least one student.</div>
                  ) : (
                    <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, overflow: "auto", maxHeight: 340 }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                        <thead>
                          <tr>
                            <th style={pth}>Row</th>
                            <th style={pth}>Student</th>
                            <th style={pth}>Details</th>
                            <th style={pth}>Interview Template</th>
                            <th style={pth}>Check</th>
                          </tr>
                        </thead>
                        <tbody>
                          {shown.map(r => {
                            const cell = { verticalAlign: "top", background: r.action === "error" ? C.redLight : "#fff", border: `1px solid ${C.border}`, padding: "6px 10px" };
                            return (
                              <tr key={r.line}>
                                <td style={{ ...cell, color: C.muted }}>{r.line}</td>
                                <td style={cell}>
                                  <div style={{ fontWeight: 700, color: C.text }}>{r.name || "—"}</div>
                                  <div style={{ fontSize: 11, color: C.muted }}>{r.studentId || "—"}</div>
                                </td>
                                <td style={cell}>
                                  {r.action !== "error" && (<>
                                    <div style={{ fontSize: 11 }}>{r.phone || "—"}</div>
                                    <div style={{ fontSize: 11 }}>{r.email || "—"}</div>
                                    <div style={{ fontSize: 10.5, color: C.muted, marginTop: 2 }}>
                                      {r.detailsFrom === "csv" ? "From your CSV" : r.detailsFrom === "directory" ? `From Results Directory (${r.dirFile})` : r.detailsFrom === "mixed" ? `CSV + Results Directory (${r.dirFile})` : ""}
                                    </div>
                                    {r.missing?.length > 0 && <div style={{ fontSize: 11, color: C.red, fontWeight: 700, marginTop: 2 }}>⚠️ Missing: {r.missing.join(", ")}</div>}
                                    {r.mismatches?.map(m => <div key={m} style={{ fontSize: 11, color: C.red, marginTop: 2 }}>⚠️ {m}</div>)}
                                    {r.action === "update" && (() => {
                                      const changes = changesFor(r);
                                      return (
                                        <div style={{ marginTop: 6, padding: "6px 8px", borderRadius: 6, background: C.blueLight || "#eff6ff", fontSize: 11, lineHeight: 1.5 }}>
                                          {changes.length === 0 ? (
                                            <span style={{ color: C.muted }}>Same as current record — nothing changes</span>
                                          ) : (<>
                                            <div style={{ fontWeight: 700, color: C.blue }}>Changes vs current record:</div>
                                            {changes.map(c => (
                                              <div key={c.k}>
                                                <span style={{ color: C.muted }}>{c.label}: </span>
                                                <span style={{ textDecoration: "line-through", color: C.muted }}>{c.from || "(blank)"}</span>
                                                {" → "}
                                                <strong style={{ color: c.to ? C.text : C.red }}>{c.to || "(blank)"}</strong>
                                              </div>
                                            ))}
                                          </>)}
                                        </div>
                                      );
                                    })()}
                                  </>)}
                                </td>
                                <td style={cell}>{r.templateSlot ? slotLabel(r.templateSlot) : (r.rawTemplate || "—")}</td>
                                <td style={cell}>
                                  {r.action === "error"
                                    ? <div style={{ color: C.red, lineHeight: 1.5 }}>{r.errors.map(e => <div key={e}>{e}</div>)}</div>
                                    : r.action === "update" ? (() => {
                                      const prev = uploadById.get(liveById.get(r.id)?.uploadId);
                                      return (<>
                                        <Badge color="blue">Update</Badge>
                                        <div style={{ fontSize: 10.5, color: C.muted, marginTop: 4, lineHeight: 1.4 }}>
                                          {prev ? <>Already in <strong style={{ color: C.text }}>{prev.fileName}</strong> · {fmtDate(prev.uploadedAt)}</> : "Already on the eligibility list"}
                                        </div>
                                      </>);
                                    })() : <Badge color="green">New</Badge>}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: C.text }}>
                    <strong>Cohort for this file</strong>
                    <CohortSelect cohorts={cohorts} value={eligImportCohort} onChange={setEligImportCohort} style={{ width: 260 }} />
                    <span style={{ color: C.muted }}>Applied to every student in the file. Manage the list with <strong>Manage Cohorts</strong>.</span>
                  </div>
                  <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                    <Btn variant="secondary" onClick={() => { setEligPreview(null); setImportStatus(null); }}>Choose Another File</Btn>
                    <Btn onClick={confirmEligibilityUpload} disabled={validRows.length === 0}>
                      Upload {validRows.length} valid row{validRows.length === 1 ? "" : "s"}{errorRows.length > 0 ? ` (skip ${errorRows.length})` : ""}
                    </Btn>
                  </div>
                </div>
              );
            })()}

            {importStatus === "checking" && (
              <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>
                <div style={{ marginBottom: 8, fontWeight: 600, color: C.text }}>Checking…</div>
                Looking up student details in the Results Directory.
              </div>
            )}

            {importStatus === "importing" && (
              <div style={{ textAlign: "center", padding: "28px 0", color: C.muted, fontSize: 13 }}>
                <div style={{ marginBottom: 8, fontWeight: 600, color: C.text }}>Importing…</div>
                {isEligTab ? "Uploading eligibility, please wait." : "Writing results to database, please wait."}
              </div>
            )}

            {importStatus && typeof importStatus === "object" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ background: importStatus.errors > 0 ? "#fef3c7" : "#dcfce7", border: `1px solid ${importStatus.errors > 0 ? "#fde68a" : "#86efac"}`, borderRadius: 8, padding: "12px 16px", fontSize: 13 }}>
                  <div style={{ fontWeight: 700, color: C.text, marginBottom: 6 }}>Import complete</div>
                  <div style={{ color: C.muted, lineHeight: 1.8 }}>
                    <span style={{ color: C.green, fontWeight: 700 }}>{importStatus.added}</span> {isEligTab ? "rows" : "results"} created &nbsp;·&nbsp;
                    <span style={{ color: C.blue, fontWeight: 700 }}>{importStatus.updated}</span> {isEligTab ? "rows" : "results"} updated
                    {importStatus.errors > 0 && <> &nbsp;·&nbsp; <span style={{ color: C.red, fontWeight: 700 }}>{importStatus.errors}</span> rows skipped ({isEligTab ? "had errors in the preview" : "missing Student ID or Exam"})</>}
                  </div>
                  {importStatus.failed && <div style={{ color: C.red, marginTop: 6 }}>{importStatus.failed}</div>}
                </div>
                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <Btn variant="secondary" onClick={() => setImportStatus(null)}>Import Another</Btn>
                  <Btn onClick={() => { setShowImportModal(false); setImportStatus(null); }}>Done</Btn>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {showManageCohorts && (
        <ManageCohortsModal cohorts={cohorts} eligibility={eligibility} uploads={eligibilityUploads} onAdd={onAddCohort} onUpdate={onUpdateCohort} onDelete={onDeleteCohort} onClose={() => setShowManageCohorts(false)} />
      )}
      {cohortUpload && (
        <SetUploadCohortModal upload={cohortUpload} cohorts={cohorts} eligibility={eligibility} onSave={onSetUploadCohort} onClose={() => setCohortUpload(null)} />
      )}

      {confirmDelete && (
        <Modal title={confirmDelete._kind === "upload" ? "Delete Template from Upload" : confirmDelete._kind === "eligibility" ? "Delete Eligibility" : "Delete Result"} onClose={() => setConfirmDelete(null)} width={460}>
          <div style={{ fontSize: 13, color: C.text, marginBottom: 20, lineHeight: 1.6 }}>
            {confirmDelete._kind === "upload"
              ? <>Delete the <strong>{slotLabel(confirmDelete._slotKey)}</strong> students{confirmDelete._count != null ? ` (${confirmDelete._count})` : ""} from the upload <strong>{confirmDelete.fileName || "—"}</strong> ({fmtDateTimeShort(confirmDelete.uploadedAt)})?<br /><br />
                  {uploadSlots(confirmDelete).length > 1 && <>Other templates in this file are not affected.<br /><br /></>}
                  These students are removed from the eligibility list now — except anyone who's also in another upload for this template. You can restore them from <strong>Upload History → Deleted</strong> for {ELIG_UPLOAD_RETENTION_DAYS} days; after that they're permanently deleted.</>
              : confirmDelete._kind === "eligibility"
              ? <>Delete <strong>{confirmDelete.name || confirmDelete.studentId}</strong>'s eligibility for {slotLabel(confirmDelete.templateSlot)}? This cannot be undone.</>
              : <>Delete the result for <strong>{confirmDelete.name || confirmDelete.studentId}</strong> — {confirmDelete.examName}? This cannot be undone.</>}
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Btn>
            <Btn variant="danger" onClick={async () => {
              if (confirmDelete._kind === "upload") await onDeleteEligibilityUploadPart(confirmDelete, confirmDelete._slotKey);
              else await (confirmDelete._kind === "eligibility" ? onDeleteEligibility : onDeleteResult)(confirmDelete.id);
              setConfirmDelete(null);
            }}>Delete</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Page: Drive Expenses ───────────────────────────────────────────────────────

// One row's inline-editable cells — hosts ExpenseLineItemRow (the same field-editing logic used
// by the exam-details entry point) plus a leading exam picker, wired for autosave via onCommit.
function DriveExpenseTableRow({ item, catKey, offlineExams, canWrite, onChange, onCommit, onRemove }) {
  const exam = offlineExams.find(e => e.id === item.examId);
  const locationOptions = exam?.locations || [];
  const leadingCells = (
    <td style={{ ...expTd, minWidth: 130 }}>
      <select style={inputS} value={item.examId || ""} disabled={!canWrite}
        onChange={e => { const patch = { examId: e.target.value }; onChange(patch); onCommit?.(patch); }}>
        <option value=""></option>
        {offlineExams.map(ex => <option key={ex.id} value={ex.id}>{examShortLabel(ex)}</option>)}
      </select>
      <div style={{ fontSize: 11, color: C.muted, marginTop: 3 }}>{exam ? fmtDate(exam.mainStartDate) : "—"}</div>
    </td>
  );
  return (
    <ExpenseLineItemRow item={item} catKey={catKey} examId={item.examId} locationOptions={locationOptions}
      disabled={!canWrite} onChange={onChange} onCommit={onCommit} onRemove={onRemove} leadingCells={leadingCells} />
  );
}

// Keeps a local draft of one row so mid-edit keystrokes aren't clobbered by the Firestore listener
// refreshing `item` out from under it, and calls onSave whenever a field commits (see ExpenseLineItemRow
// for which fields commit immediately vs. on blur).
function DriveExpenseEditableRow({ item, catKey, offlineExams, expenses, canWrite, onSave, onRemove }) {
  const [draft, setDraft] = useState(item);
  const exam = offlineExams.find(ex => ex.id === draft.examId);
  const locked = !!exam && (expenses || []).find(e => e.id === exam.id)?.status === "final";
  const editable = canWrite && !locked;

  const handleChange = (patch) => setDraft(d => ({ ...d, ...patch }));
  const handleCommit = (patch) => {
    const next = patch ? { ...draft, ...patch } : draft;
    if (!next.examId) return;
    onSave(next);
  };

  return (
    <DriveExpenseTableRow item={draft} catKey={catKey} offlineExams={offlineExams}
      canWrite={editable} onChange={handleChange} onCommit={handleCommit} onRemove={onRemove} />
  );
}

function DriveExpenseCategoryPage({ catKey, exams, expenses, onSaveExpense, role }) {
  const canWrite = can(role, "expenses.write");
  const offlineExams = [...(exams || [])].filter(e => OFFLINE_EXAM_TYPES.includes(e.type))
    .sort((a, b) => (b.mainStartDate || "").localeCompare(a.mainStartDate || ""));

  const items = offlineExams.flatMap(exam => {
    const doc = (expenses || []).find(e => e.id === exam.id);
    return (doc?.categories?.[catKey]?.items || []).map(it => ({ ...it, examId: exam.id }));
  });

  // Newly added rows with no real content yet, so they haven't round-tripped through Firestore.
  // Once a row's content survives the cleaning filter below it appears in `items` instead, so we
  // drop it here to avoid rendering the same row twice.
  const [pendingItems, setPendingItems] = useState([]);
  const visiblePending = pendingItems.filter(p => !items.some(it => it.id === p.id));

  const saveItemsForExam = async (examId, itemsForExam) => {
    const doc = (expenses || []).find(e => e.id === examId);
    const cleaned = itemsForExam
      .filter(it => it.description || it.amount || it.venueName || it.vendorName || it.vendorId || it.prId
        || it.purpose || it.claimId || (it.drivePocs && it.drivePocs.length > 0))
      .map(({ uploading, uploadProgress, examId: _e, ...rest }) => ({ ...rest, amount: parseFloat(rest.amount) || 0 }));
    await onSaveExpense(examId, { [catKey]: { items: cleaned } }, doc?.status || "draft");
  };

  const saveItem = async (draftIn, originalExamId) => {
    const draft = draftIn.addedAt ? draftIn : { ...draftIn, addedAt: new Date().toISOString() };
    const exists = items.some(it => it.id === draft.id);
    const nextItems = exists ? items.map(it => it.id === draft.id ? draft : it) : [...items, draft];
    const examIdsToSave = new Set([draft.examId, originalExamId].filter(Boolean));
    for (const examId of examIdsToSave) {
      await saveItemsForExam(examId, nextItems.filter(it => it.examId === examId));
    }
  };
  const removeItem = async (item) => {
    if (!items.some(it => it.id === item.id)) { setPendingItems(p => p.filter(x => x.id !== item.id)); return; }
    const nextItems = items.filter(it => it.id !== item.id);
    await saveItemsForExam(item.examId, nextItems.filter(it => it.examId === item.examId));
  };

  const addItem = () => setPendingItems(p => [...p, {
    id: crypto.randomUUID(), examId: offlineExams[0]?.id || "",
    description: "", amount: "", location: "",
    venueName: "", vendorName: "", vendorId: "", prId: "", prStatus: "",
    drivePocs: [], commutePlan: "", paymentCategory: "", paymentMode: "", purpose: "", cashMemoNeeded: "", claimId: "", claimIdStatus: "",
    date: "", receiptUrl: "", receiptPath: "", addedAt: "",
  }]);

  if (offlineExams.length === 0) {
    return <EmptyState icon="📋" title="No Offline drives yet" sub="Offline Placement Exams will appear here once scheduled in Exam Details." />;
  }

  const rows = [...items, ...visiblePending];

  return (
    <div>
      {canWrite && (
        <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
          <Btn size="sm" variant="ghost" onClick={addItem}>+ Add item</Btn>
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyState icon="💰" title={`No ${CATEGORY_LABELS[catKey].toLowerCase()} entries yet`} sub="Click + Add item to get started." />
      ) : (
        <div style={{ overflowX: "auto", border: `1px solid ${C.border}`, borderRadius: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <ExpenseTableHeaderRow catKey={catKey} showExamCol />
            </thead>
            <tbody>
              {rows.map(item => (
                <DriveExpenseEditableRow key={item.id} item={item} catKey={catKey} offlineExams={offlineExams} expenses={expenses}
                  canWrite={canWrite} onSave={draft => saveItem(draft, item.examId)} onRemove={() => removeItem(item)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ExpensesPage({ exams, expenses, onSaveExpense, onDeleteExpense, role }) {
  const EXPENSES_PAGE_SIZE = 10;
  const [expPage, setExpPage] = useState(1);
  const [filterExamId, setFilterExamId] = useState("");
  const [filterLocation, setFilterLocation] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterDateStart, setFilterDateStart] = useState("");
  const [filterDateEnd, setFilterDateEnd] = useState("");
  const [groupBy, setGroupBy] = useState("none"); // "none" | "category" | "location"
  const [expenseModalExam, setExpenseModalExam] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [expTab, setExpTab] = useState("dashboard");

  useEffect(() => { setExpPage(1); }, [filterExamId, filterLocation, filterStatus, filterDateStart, filterDateEnd]);

  const offlineExams = (exams || []).filter(e => OFFLINE_EXAM_TYPES.includes(e.type));
  const allLocations = [...new Set(offlineExams.flatMap(e => e.locations || []))].sort();

  const examTitle = (exam) => exam ? `${exam.type}${exam.cycle ? ` — Cycle ${exam.cycle}` : ""}` : "Unknown exam";

  // Records table — filtered by exam / status / date range (not location, since location is a per-line-item attribute).
  const records = (expenses || [])
    .map(exp => ({ ...exp, exam: offlineExams.find(e => e.id === exp.id) }))
    .filter(r => r.exam)
    .filter(r => {
      if (filterExamId && r.id !== filterExamId) return false;
      if (filterStatus && r.status !== filterStatus) return false;
      if (filterDateStart && r.exam.mainStartDate && r.exam.mainStartDate < filterDateStart) return false;
      if (filterDateEnd && r.exam.mainStartDate && r.exam.mainStartDate > filterDateEnd) return false;
      return true;
    })
    .sort((a, b) => (b.exam.mainStartDate || "").localeCompare(a.exam.mainStartDate || ""));

  // Flattened line items — used for summary cards, location grouping and CSV export (full granularity).
  const flatItems = records.flatMap(r =>
    CATEGORY_KEYS.flatMap(catKey =>
      (r.categories?.[catKey]?.items || []).map(item => ({ ...item, category: catKey, examId: r.id, exam: r.exam }))
    )
  );
  const filteredItems = flatItems.filter(it => !filterLocation || it.location === filterLocation);

  const summary = {
    ...CATEGORY_KEYS.reduce((acc, k) => ({ ...acc, [k]: filteredItems.filter(it => it.category === k).reduce((s, it) => s + (it.amount || 0), 0) }), {}),
    total: filteredItems.reduce((s, it) => s + (it.amount || 0), 0),
  };

  const byLocation = allLocations.map(loc => {
    const locItems = filteredItems.filter(it => it.location === loc);
    const dates = [...new Set(locItems.map(it => it.exam?.mainStartDate).filter(Boolean))].sort();
    return {
      location: loc,
      dates: dates.map(fmtDate).join(", "),
      ...CATEGORY_KEYS.reduce((acc, k) => ({ ...acc, [k]: locItems.filter(it => it.category === k).reduce((s, it) => s + (it.amount || 0), 0) }), {}),
      total: locItems.reduce((s, it) => s + (it.amount || 0), 0),
    };
  }).filter(l => l.total > 0);

  // Venue-name breakdown — unlike Location (a fixed pre-declared list per exam), the actual venue
  // (college/hall) is freeform and differs every cycle, so this groups by whatever was typed in.
  const byVenue = Object.values(
    filteredItems.filter(it => it.category === "venue").reduce((acc, it) => {
      const key = `${it.venueName || "(Unnamed venue)"}|${it.location || ""}`;
      if (!acc[key]) acc[key] = { venueName: it.venueName || "(Unnamed venue)", location: it.location || "—", total: 0, exams: new Set(), dates: new Set() };
      acc[key].total += it.amount || 0;
      acc[key].exams.add(examTitle(it.exam));
      if (it.exam?.mainStartDate) acc[key].dates.add(it.exam.mainStartDate);
      return acc;
    }, {})
  ).map(v => ({ ...v, exams: [...v.exams].join(", "), dates: [...v.dates].sort().map(fmtDate).join(", ") })).sort((a, b) => b.total - a.total);

  const exportCSV = () => {
    const sorted = [...filteredItems].sort((a, b) => {
      if (groupBy === "category") return a.category.localeCompare(b.category) || (a.location || "").localeCompare(b.location || "");
      if (groupBy === "location") return (a.location || "").localeCompare(b.location || "") || a.category.localeCompare(b.category);
      if (groupBy === "venue") return (a.venueName || "").localeCompare(b.venueName || "");
      return 0;
    });
    const headers = ["Exam", "Cycle", "Category", "Location", "Venue Name", "Vendor Name", "Vendor ID", "PR ID", "PR Status",
      "Purpose", "Drive POC", "Commute Plan", "Payment Category", "Payment Mode", "Cash Memo Needed", "Claim ID", "Claim ID Status",
      "Description", "Amount", "Date", "Status"];
    const rows = sorted.map(it => [
      it.exam.type, it.exam.cycle || "", CATEGORY_LABELS[it.category], it.location || "", it.venueName || "",
      it.vendorName || "", it.vendorId || "", it.prId || "", it.prStatus || "",
      it.purpose || "", (it.drivePocs || []).join(", "), it.commutePlan || "", it.paymentCategory || "", it.paymentMode || "", it.cashMemoNeeded || "", it.claimId || "", it.claimIdStatus || "",
      it.description || "", it.amount || 0, it.date || "", it.exam && expenses.find(e => e.id === it.examId)?.status || "",
    ]);
    const csv = [headers, ...rows].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `drive-expenses-${groupBy}-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
  };

  const totalPages = Math.max(1, Math.ceil(records.length / EXPENSES_PAGE_SIZE));
  const pageRecords = records.slice((expPage - 1) * EXPENSES_PAGE_SIZE, expPage * EXPENSES_PAGE_SIZE);
  const hasFilters = filterExamId || filterLocation || filterStatus || filterDateStart || filterDateEnd;
  const clearFilters = () => { setFilterExamId(""); setFilterLocation(""); setFilterStatus(""); setFilterDateStart(""); setFilterDateEnd(""); };

  const thBase = { fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: C.muted, textAlign: "left", padding: "10px 14px", whiteSpace: "nowrap" };
  const tdS = { padding: "10px 14px", borderTop: `1px solid ${C.border}`, fontSize: 13 };

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Drive Expenses</h1>
        <p style={{ color: C.muted, fontSize: 13, marginTop: 4 }}>Single source of truth for Venue, Travel, Accommodation & Food costs across Offline Drives.</p>
      </div>

      {/* Tabs: Dashboard is read-only analysis; each category tab is where entries actually get added/edited. */}
      <div style={{ display: "flex", gap: 4, borderBottom: `1px solid ${C.border}`, marginBottom: 20 }}>
        {[{ id: "dashboard", label: "Dashboard" }, ...CATEGORY_KEYS.map(k => ({ id: k, label: CATEGORY_LABELS[k] }))].map(t => (
          <button key={t.id} onClick={() => setExpTab(t.id)} style={{
            background: "none", border: "none", borderBottom: `2px solid ${expTab === t.id ? C.accent : "transparent"}`,
            marginBottom: -1, padding: "8px 18px", fontSize: 13, fontWeight: 700, cursor: "pointer",
            color: expTab === t.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s",
          }}>{t.label}</button>
        ))}
      </div>

      {expTab !== "dashboard" && (
        <DriveExpenseCategoryPage catKey={expTab} exams={exams} expenses={expenses} onSaveExpense={onSaveExpense} role={role} />
      )}

      {expTab === "dashboard" && (
      <>
      {/* Filters */}
      <Card style={{ padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
          <Field label="Exam / Cycle" value={filterExamId} onChange={setFilterExamId}
            options={offlineExams.map(e => ({ v: e.id, l: examTitle(e) }))} />
          <Field label="Location" value={filterLocation} onChange={setFilterLocation} options={allLocations} />
          <Field label="Status" value={filterStatus} onChange={setFilterStatus} options={[{ v: "draft", l: "Draft" }, { v: "final", l: "Final" }]} />
          <Field label="From" type="date" value={filterDateStart} onChange={setFilterDateStart} />
          <Field label="To" type="date" value={filterDateEnd} onChange={setFilterDateEnd} />
          {hasFilters && (
            <button onClick={clearFilters} style={{ background: "none", border: "none", color: C.muted, fontSize: 12, cursor: "pointer", fontFamily: "inherit", padding: "9px 6px" }}>Clear filters</button>
          )}
        </div>
      </Card>

      {/* Summary + groupBy */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Group export by</div>
        <div style={{ display: "flex", gap: 4, background: C.surfaceAlt, borderRadius: 8, padding: 4, border: `1px solid ${C.border}` }}>
          {[{ id: "none", label: "None" }, { id: "category", label: "Category" }, { id: "location", label: "Location" }, { id: "venue", label: "Venue" }].map(g => (
            <button key={g.id} onClick={() => setGroupBy(g.id)} style={{ background: groupBy === g.id ? C.surface : "transparent", border: "none", borderRadius: 6, padding: "5px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", color: groupBy === g.id ? C.text : C.muted, fontFamily: "inherit", boxShadow: groupBy === g.id ? "0 1px 3px rgba(0,0,0,0.08)" : "none" }}>{g.label}</button>
          ))}
        </div>
      </div>

      {groupBy === "location" && byLocation.length > 0 ? (
        <Card style={{ padding: 0, overflow: "hidden", marginBottom: 20 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                {["Location", "Drive Date", ...CATEGORY_KEYS.map(k => CATEGORY_LABELS[k]), "Total"].map(h => (
                  <th key={h} style={thBase}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {byLocation.map(l => (
                <tr key={l.location}>
                  <td style={{ ...tdS, fontWeight: 700 }}>{l.location}</td>
                  <td style={{ ...tdS, color: C.muted }}>{l.dates || "—"}</td>
                  {CATEGORY_KEYS.map(k => (
                    <td key={k} style={tdS}>₹{l[k].toLocaleString("en-IN")}</td>
                  ))}
                  <td style={{ ...tdS, fontWeight: 800 }}>₹{l.total.toLocaleString("en-IN")}</td>
                </tr>
              ))}
              <tr style={{ background: C.accentLight }}>
                <td style={{ ...tdS, fontWeight: 800 }} colSpan={2}>Grand Total</td>
                {CATEGORY_KEYS.map(k => (
                  <td key={k} style={{ ...tdS, fontWeight: 800 }}>₹{summary[k].toLocaleString("en-IN")}</td>
                ))}
                <td style={{ ...tdS, fontWeight: 800 }}>₹{summary.total.toLocaleString("en-IN")}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      ) : groupBy === "venue" ? (
        byVenue.length > 0 ? (
          <Card style={{ padding: 0, overflow: "hidden", marginBottom: 20 }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ background: C.surfaceAlt }}>
                  {["Venue Name", "Location", "Drive Date", "Exam / Cycle", "Venue Total"].map(h => (
                    <th key={h} style={thBase}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {byVenue.map(v => (
                  <tr key={`${v.venueName}|${v.location}`}>
                    <td style={{ ...tdS, fontWeight: 700 }}>{v.venueName}</td>
                    <td style={{ ...tdS, color: C.muted }}>{v.location}</td>
                    <td style={{ ...tdS, color: C.muted }}>{v.dates || "—"}</td>
                    <td style={{ ...tdS, color: C.muted }}>{v.exams}</td>
                    <td style={{ ...tdS, fontWeight: 800 }}>₹{v.total.toLocaleString("en-IN")}</td>
                  </tr>
                ))}
                <tr style={{ background: C.accentLight }}>
                  <td style={{ ...tdS, fontWeight: 800 }} colSpan={4}>Grand Total (Venue category)</td>
                  <td style={{ ...tdS, fontWeight: 800 }}>₹{summary.venue.toLocaleString("en-IN")}</td>
                </tr>
              </tbody>
            </table>
          </Card>
        ) : (
          <EmptyState icon="📍" title="No venue expenses yet" sub="Add a Venue line item with a venue name to see the breakdown here." />
        )
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 12, marginBottom: 20 }}>
          {CATEGORY_KEYS.map(k => (
            <Card key={k} style={{ padding: 14 }}>
              <p style={{ fontSize: 11, color: C.muted, margin: 0 }}>{CATEGORY_LABELS[k]}</p>
              <p style={{ fontSize: 18, fontWeight: 800, color: C.text, margin: "4px 0 0" }}>₹{summary[k].toLocaleString("en-IN")}</p>
            </Card>
          ))}
          <Card style={{ padding: 14, background: C.accentLight }}>
            <p style={{ fontSize: 11, color: C.muted, margin: 0 }}>Grand Total</p>
            <p style={{ fontSize: 18, fontWeight: 800, color: C.text, margin: "4px 0 0" }}>₹{summary.total.toLocaleString("en-IN")}</p>
          </Card>
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
        <button onClick={exportCSV} disabled={filteredItems.length === 0} style={{ display: "flex", alignItems: "center", gap: 6, background: filteredItems.length === 0 ? C.surfaceAlt : C.surface, border: `1.5px solid ${filteredItems.length === 0 ? C.border : C.accent}`, borderRadius: 7, padding: "6px 14px", fontSize: 12, fontWeight: 700, cursor: filteredItems.length === 0 ? "not-allowed" : "pointer", color: filteredItems.length === 0 ? C.muted : C.accent, fontFamily: "inherit" }}>
          Export CSV
        </button>
      </div>

      {/* Records table */}
      {records.length === 0 ? (
        <EmptyState icon="💰" title="No drive expenses yet" sub="Add a drive expense to start building the central expense record." />
      ) : (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                {["Exam / Cycle", "Drive Date", "Locations", "Venue", "Travel", "Accomm.", "Food", "Total", "Status", ""].map(h => (
                  <th key={h} style={thBase}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageRecords.map(r => (
                <tr key={r.id}>
                  <td style={tdS}>{examTitle(r.exam)}</td>
                  <td style={{ ...tdS, color: C.muted }}>{fmtDate(r.exam.mainStartDate)}</td>
                  <td style={{ ...tdS, color: C.muted }}>{(r.exam.locations || []).join(", ") || "—"}</td>
                  <td style={tdS}>₹{sumCategory(r.categories?.venue?.items).toLocaleString("en-IN")}</td>
                  <td style={tdS}>₹{sumCategory(r.categories?.travel?.items).toLocaleString("en-IN")}</td>
                  <td style={tdS}>₹{sumCategory(r.categories?.accommodation?.items).toLocaleString("en-IN")}</td>
                  <td style={tdS}>₹{sumCategory(r.categories?.food?.items).toLocaleString("en-IN")}</td>
                  <td style={{ ...tdS, fontWeight: 800 }}>₹{expenseGrandTotal(r).toLocaleString("en-IN")}</td>
                  <td style={tdS}><Badge color={r.status === "final" ? "green" : "gray"}>{r.status === "final" ? "Final" : "Draft"}</Badge></td>
                  <td style={{ ...tdS, textAlign: "right", whiteSpace: "nowrap" }}>
                    <Btn size="sm" variant="secondary" onClick={() => setExpenseModalExam(r.exam)}>View</Btn>
                    {can(role, "expenses.write") && (
                      <button onClick={() => setConfirmDelete(r)} style={{ marginLeft: 8, background: "none", border: "none", cursor: "pointer", color: C.red, fontSize: 12 }}>Delete</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {totalPages > 1 && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 14px", borderTop: `1px solid ${C.border}` }}>
              <span style={{ fontSize: 12, color: C.muted }}>
                {(expPage - 1) * EXPENSES_PAGE_SIZE + 1}–{Math.min(expPage * EXPENSES_PAGE_SIZE, records.length)} of {records.length}
              </span>
              <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <button onClick={() => setExpPage(p => Math.max(1, p - 1))} disabled={expPage === 1} style={{ border: `1px solid ${C.border}`, background: expPage === 1 ? C.surfaceAlt : "#fff", color: expPage === 1 ? C.muted : C.text, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: expPage === 1 ? "default" : "pointer", fontFamily: "inherit" }}>← Prev</button>
                {Array.from({ length: totalPages }, (_, i) => i + 1).map(n => (
                  <button key={n} onClick={() => setExpPage(n)} style={{ border: `1px solid ${n === expPage ? C.accent : C.border}`, background: n === expPage ? C.accent : "#fff", color: n === expPage ? "#fff" : C.text, borderRadius: 6, padding: "5px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", minWidth: 32 }}>{n}</button>
                ))}
                <button onClick={() => setExpPage(p => Math.min(totalPages, p + 1))} disabled={expPage === totalPages} style={{ border: `1px solid ${C.border}`, background: expPage === totalPages ? C.surfaceAlt : "#fff", color: expPage === totalPages ? C.muted : C.text, borderRadius: 6, padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: expPage === totalPages ? "default" : "pointer", fontFamily: "inherit" }}>Next →</button>
              </div>
            </div>
          )}
        </Card>
      )}

      {expenseModalExam && (
        <ExpenseFormModal
          exam={expenseModalExam}
          expenseDoc={(expenses || []).find(e => e.id === expenseModalExam.id)}
          onSave={(categories, status) => onSaveExpense(expenseModalExam.id, categories, status)}
          onClose={() => setExpenseModalExam(null)}
          canWrite={false}
        />
      )}

      {confirmDelete && (
        <Modal title="Delete Drive Expense" onClose={() => setConfirmDelete(null)} width={420}>
          <div style={{ fontSize: 13, color: C.text, marginBottom: 20, lineHeight: 1.6 }}>
            Delete all recorded expenses for <strong>{examTitle(confirmDelete.exam)}</strong>? This removes every line item and receipt, and cannot be undone.
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Btn>
            <Btn variant="danger" onClick={async () => { await onDeleteExpense(confirmDelete.id); setConfirmDelete(null); }}>Delete</Btn>
          </div>
        </Modal>
      )}
      </>
      )}
    </div>
  );
}

// ─── Page: Interviews ──────────────────────────────────────────────────────────
// Bucket A / NxtMock and Bucket A / TR1 have their table columns wired; everything
// else is still header/tab structure only, pending decisions on data and sourcing.
// NxtMock rows come from the Dashboard (via a service account); TR1 rows come
// from the Interview App. Both are wired later.

const INTERVIEW_BUCKETS = [
  // Lives in the same tab bar as every bucket rather than a separate collapsible panel above
  // it — one navigation idiom instead of two, and it costs zero space once someone has picked
  // an actual bucket to look at.
  { id: "OVERVIEW", label: "Overview", subheaders: [] },
  { id: "A", label: "Bucket A", subheaders: ["NxtMock", "TR1", "TR2"] },
  { id: "B", label: "Bucket B", subheaders: ["TR1", "TR2"] },
  { id: "C", label: "Bucket C", subheaders: [] },
  { id: "FRONTEND", label: "Frontend Development", subheaders: [] },
  { id: "FRONTEND2", label: "Frontend Development 2.0", subheaders: [] },
  { id: "DSA", label: "Programming with Problem Solving (DSA)", subheaders: [] },
  { id: "DSA2", label: "Programming with Problem Solving (DSA) 2.0", subheaders: [] },
  { id: "SWE", label: "Software Engineering Fundamentals", subheaders: [] },
  { id: "BACKEND", label: "Backend Development", subheaders: [] },
  { id: "IRPL1", label: "IRP L1", subheaders: [] },
  { id: "IRPGENAI", label: "IRP Gen AI", subheaders: [] },
];

const NXTMOCK_COLUMNS = [
  { key: "userId", label: "User ID" },
  { key: "interviewId", label: "Interview ID" },
  { key: "attemptStartAt", label: "Interview Attempt Start Date Time" },
  { key: "avgRating", label: "Average User Interview Rating" },
  { key: "durationMinutes", label: "Interview Attempt Duration in Minutes" },
  { key: "qualificationStatus", label: "Qualification Status" },
];

// Colored segments for the scoring columns, matching the grouped-header treatment
// used in the other buckets' tables.
const TR1_GROUPS = {
  problem1: { name: "Problem 1", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  problem2: { name: "Problem 2", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  dsaTheory: { name: "DSA Theory / Rapid Fire", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  coreCsTheory: { name: "Core CS Theory / Rapid Fire", header: "#7030A0", headerText: "#fff", sub: "#E8DAEF", subText: "#1f2937" },
};

const TR1_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "candidateResume", label: "Candidate Resume" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "codingProblemAsked", label: "Coding Problem asked" },
  { key: "p1ProblemSolvingRating", label: "Problem 1 - Problem Solving (Rating out of 5)", group: TR1_GROUPS.problem1 },
  { key: "p1ProblemSolvingRemarks", label: "Problem 1 - Remarks on Problem Solving", group: TR1_GROUPS.problem1 },
  { key: "p1CodeImplementationRating", label: "Problem 1 - Code Implementation (Rating out of 5)", group: TR1_GROUPS.problem1 },
  { key: "p1CodeImplementationRemarks", label: "Problem 1 - Remarks on Code Implementation", group: TR1_GROUPS.problem1 },
  { key: "p2ProblemSolvingRating", label: "Problem 2 - Problem Solving (Rating out of 5)", group: TR1_GROUPS.problem2 },
  { key: "p2ProblemSolvingRemarks", label: "Problem 2 - Remarks on Problem Solving", group: TR1_GROUPS.problem2 },
  { key: "p2CodeImplementationRating", label: "Problem 2 - Code Implementation (Rating out of 5)", group: TR1_GROUPS.problem2 },
  { key: "p2CodeImplementationRemarks", label: "Problem 2 - Remarks on Code Implementation", group: TR1_GROUPS.problem2 },
  { key: "dsaTheoryQ1", label: "DSA Theory/ rapid fire question 1", group: TR1_GROUPS.dsaTheory },
  { key: "dsaTheoryQ1Remarks", label: "Remarks on DSA Theory/ rapid fire question 1", group: TR1_GROUPS.dsaTheory },
  { key: "coreCsTheoryQ1", label: "Core CS Theory/ rapid fire question 1", group: TR1_GROUPS.coreCsTheory },
  { key: "coreCsTheoryQ1Remarks", label: "Remarks on Core CS Theory / rapid fire question 1", group: TR1_GROUPS.coreCsTheory },
  { key: "overallComments", label: "Overall Comments" },
  { key: "totalScore", label: "Total Score (out of 100)" },
  { key: "finalStatus", label: "Final Status" },
];

// Bucket B / TR1 groups its scoring columns under three colored part headers,
// matching the interviewer scorecard template (see BUCKET_B_TR1_GROUPS below).
const BUCKET_B_TR1_GROUPS = {
  part1: { name: "Part 1: Take-Home Assignment Drill-Down", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  part2: { name: "Part 2: Frontend Conceptual Discussion", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  part3: { name: "Part 3: React Live Coding", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
};

const BUCKET_B_TR1_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "candidateResume", label: "Candidate Resume" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "solutionOwnershipDepth", label: "Solution Ownership & Depth", group: BUCKET_B_TR1_GROUPS.part1 },
  { key: "architecturalDecisionsTradeoffs", label: "Architectural Decisions & Trade-offs", group: BUCKET_B_TR1_GROUPS.part1 },
  { key: "edgeCasesLimitationsAwareness", label: "Edge Cases & Limitations Awareness", group: BUCKET_B_TR1_GROUPS.part1 },
  { key: "part1Avg", label: "Part 1 Avg", group: BUCKET_B_TR1_GROUPS.part1 },
  { key: "javascript", label: "JavaScript", group: BUCKET_B_TR1_GROUPS.part2 },
  { key: "react", label: "React", group: BUCKET_B_TR1_GROUPS.part2 },
  { key: "htmlCssWeb", label: "HTML + CSS + Web", group: BUCKET_B_TR1_GROUPS.part2 },
  { key: "restApis", label: "REST APIs", group: BUCKET_B_TR1_GROUPS.part2 },
  { key: "part2Avg", label: "Part 2 Avg", group: BUCKET_B_TR1_GROUPS.part2 },
  { key: "problemBreakdownPlanning", label: "Problem Breakdown & Planning", group: BUCKET_B_TR1_GROUPS.part3 },
  { key: "reactHooksUsage", label: "React & Hooks Usage", group: BUCKET_B_TR1_GROUPS.part3 },
  { key: "codeStructureClarity", label: "Code Structure & Clarity", group: BUCKET_B_TR1_GROUPS.part3 },
  { key: "part3Avg", label: "Part 3 Avg", group: BUCKET_B_TR1_GROUPS.part3 },
  { key: "finalScore", label: "Final Score ( out of 15 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "status", label: "Status" },
];

const BUCKET_B_TR2_GROUPS = {
  part1: { name: "Part 1: Resume-Based Drill-Down", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  part2: { name: "Part 2: DSA Problem Solving", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
};

const BUCKET_B_TR2_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "candidateResume", label: "Candidate Resume" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "depthAuthenticity", label: "Depth & Authenticity", group: BUCKET_B_TR2_GROUPS.part1 },
  { key: "technicalDecisionsTradeoffs", label: "Technical Decisions & Trade-offs", group: BUCKET_B_TR2_GROUPS.part1 },
  { key: "failuresLimitationsReasoning", label: "Failures / Limitations Reasoning", group: BUCKET_B_TR2_GROUPS.part1 },
  { key: "part1Avg", label: "Part 1 Avg", group: BUCKET_B_TR2_GROUPS.part1 },
  { key: "approachReasoning", label: "Approach & Reasoning", group: BUCKET_B_TR2_GROUPS.part2 },
  { key: "edgeCasesCorrectness", label: "Edge Cases & Correctness", group: BUCKET_B_TR2_GROUPS.part2 },
  { key: "complexityAwareness", label: "Complexity Awareness", group: BUCKET_B_TR2_GROUPS.part2 },
  { key: "part2Avg", label: "Part 2 Avg", group: BUCKET_B_TR2_GROUPS.part2 },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 10 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "status", label: "Status" },
];

// IRP L1 — added 2026-09-24, standalone Interviews bucket (own top-level tab, no subheaders).
// Same three-part rubric shape/names as Bucket B's TR1 (see BUCKET_B_TR1_GROUPS above), plus a
// Part N Remarks column after each part's Avg and a Communication section, per a scorecard
// template screenshot the user gave directly. Routed via DIRECT_TEMPLATE_SLOTS["IRP L1 Human
// Interview"] = "IRPL1:" (exact string given directly 2026-09-25). Rubric field mapping confirmed
// against a real completed submission 2026-09-29 — see fillIrpL1RubricColumns.
const IRP_L1_GROUPS = {
  part1: { name: "Part 1: Take-Home Assignment Drill-Down", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  part2: { name: "Part 2: Frontend Conceptual Discussion", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  part3: { name: "Part 3: React Live Coding", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  communication: { name: "Communication", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const IRP_L1_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "solutionOwnershipDepth", label: "Solution Ownership & Depth", group: IRP_L1_GROUPS.part1 },
  { key: "architecturalDecisionsTradeoffs", label: "Architectural Decisions & Trade-offs", group: IRP_L1_GROUPS.part1 },
  { key: "edgeCasesLimitationsAwareness", label: "Edge Cases & Limitations Awareness", group: IRP_L1_GROUPS.part1 },
  { key: "part1Avg", label: "Part 1 Avg", group: IRP_L1_GROUPS.part1 },
  { key: "part1Remarks", label: "Part 1 Remarks", group: IRP_L1_GROUPS.part1 },
  { key: "javascript", label: "JavaScript", group: IRP_L1_GROUPS.part2 },
  { key: "react", label: "React", group: IRP_L1_GROUPS.part2 },
  { key: "htmlCssWeb", label: "HTML + CSS + Web", group: IRP_L1_GROUPS.part2 },
  { key: "restApis", label: "REST APIs", group: IRP_L1_GROUPS.part2 },
  { key: "part2Avg", label: "Part 2 Avg", group: IRP_L1_GROUPS.part2 },
  { key: "part2Remarks", label: "Part 2 Remarks", group: IRP_L1_GROUPS.part2 },
  { key: "problemBreakdownPlanning", label: "Problem Breakdown & Planning", group: IRP_L1_GROUPS.part3 },
  { key: "reactHooksUsage", label: "React & Hooks Usage", group: IRP_L1_GROUPS.part3 },
  { key: "codeStructureClarity", label: "Code Structure & Clarity", group: IRP_L1_GROUPS.part3 },
  { key: "part3Avg", label: "Part 3 Avg", group: IRP_L1_GROUPS.part3 },
  { key: "part3Remarks", label: "Part 3 Remarks", group: IRP_L1_GROUPS.part3 },
  { key: "communicationRating", label: "Rating (0-5)", group: IRP_L1_GROUPS.communication },
  { key: "communicationRemarks", label: "Remarks", group: IRP_L1_GROUPS.communication },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score" },
  { key: "interviewIntegrityScore", label: "Integrity Score" },
  { key: "status", label: "Status" },
];

// IRP Gen AI — added 2026-10-23, standalone Interviews bucket (own top-level tab, no subheaders).
// Same leading/trailing columns as IRP L1; the four sections in between are the ones on the
// Interview App's scorecard (screenshot given directly 2026-10-23). The individual questions
// inside each section haven't been seen yet, so each section shows just its Rating and Remarks —
// see fillIrpGenAiRubricColumns.
const IRP_GEN_AI_GROUPS = {
  project: { name: "Project Discussion + Live Modification", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  concept: { name: "Concept Section", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  dsa: { name: "Basic DSA", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  communication: { name: "Communication", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const IRP_GEN_AI_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "projectRating", label: "Rating (0-5)", group: IRP_GEN_AI_GROUPS.project },
  { key: "projectRemarks", label: "Remarks", group: IRP_GEN_AI_GROUPS.project },
  { key: "conceptRating", label: "Rating (0-5)", group: IRP_GEN_AI_GROUPS.concept },
  { key: "conceptRemarks", label: "Remarks", group: IRP_GEN_AI_GROUPS.concept },
  { key: "dsaRating", label: "Rating (0-5)", group: IRP_GEN_AI_GROUPS.dsa },
  { key: "dsaRemarks", label: "Remarks", group: IRP_GEN_AI_GROUPS.dsa },
  { key: "communicationRating", label: "Rating (0-5)", group: IRP_GEN_AI_GROUPS.communication },
  { key: "communicationRemarks", label: "Remarks", group: IRP_GEN_AI_GROUPS.communication },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
];

const BUCKET_C_GROUPS = {
  part1: { name: "Part 1: Resume-Based Drill-Down", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  part2: { name: "Part 2: Problem Solving", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
};

const BUCKET_C_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "candidateResume", label: "Candidate Resume" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "depthAuthenticity", label: "Depth & Authenticity", group: BUCKET_C_GROUPS.part1 },
  { key: "technicalDecisionsTradeoffs", label: "Technical Decisions & Trade-offs", group: BUCKET_C_GROUPS.part1 },
  { key: "failuresLimitationsReasoning", label: "Failures / Limitations Reasoning", group: BUCKET_C_GROUPS.part1 },
  { key: "part1Avg", label: "Part 1 Avg", group: BUCKET_C_GROUPS.part1 },
  { key: "approachReasoning", label: "Approach & Reasoning", group: BUCKET_C_GROUPS.part2 },
  { key: "edgeCasesCorrectness", label: "Edge Cases & Correctness", group: BUCKET_C_GROUPS.part2 },
  { key: "complexityAwareness", label: "Complexity Awareness", group: BUCKET_C_GROUPS.part2 },
  { key: "part2Avg", label: "Part 2 Avg", group: BUCKET_C_GROUPS.part2 },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 10 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "status", label: "Status" },
];

// Each skill area gets its own color, matching the grouped-header treatment used in the
// other buckets' tables, so a Score/Remarks pair is instantly identifiable by section.
const FRONTEND_DEV_GROUPS = {
  project: { name: "Project Deep-Dive", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  htmlCss: { name: "HTML & CSS", header: "#C55A11", headerText: "#fff", sub: "#FBE2D5", subText: "#1f2937" },
  javascript: { name: "JavaScript", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  react: { name: "React", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  machineCoding: { name: "Machine Coding", header: "#7030A0", headerText: "#fff", sub: "#E8DAEF", subText: "#1f2937" },
  debug: { name: "Debug", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const FRONTEND_DEV_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "projectDeepDive", label: "Project Deep-Dive", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.project },
  { key: "projectRemarks", label: "Project Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.project },
  { key: "htmlCss", label: "HTML & CSS", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.htmlCss },
  { key: "htmlCssRemarks", label: "HTML & CSS Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.htmlCss },
  { key: "javascript", label: "JavaScript", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.javascript },
  { key: "javascriptRemarks", label: "JavaScript Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.javascript },
  { key: "react", label: "React", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.react },
  { key: "reactRemarks", label: "React Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.react },
  { key: "machineCoding", label: "Machine Coding", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.machineCoding },
  { key: "machineCodingRemarks", label: "Machine Coding Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.machineCoding },
  { key: "debug", label: "Debug", subLabel: "Rating (0-5)", group: FRONTEND_DEV_GROUPS.debug },
  { key: "debugRemarks", label: "Debug Remarks", subLabel: "Remarks", group: FRONTEND_DEV_GROUPS.debug },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
  // Criteria given 2026-09-14 — see frontendDevLevel.
  { key: "levels", label: "Levels" },
];

// Frontend Development 2.0 — same "Frontend Development" template in the Interview App, but from
// 2026-09-26 it gained Production Frontend and Communication sections and new Levels rules (see
// FRONTEND_V2_FROM). Same columns as v1 plus those two sections; Communication is shown but isn't
// part of Levels (confirmed 2026-12-09).
const FRONTEND_DEV_2_GROUPS = {
  ...FRONTEND_DEV_GROUPS,
  productionFrontend: { name: "Production Frontend", header: "#2F5597", headerText: "#fff", sub: "#D9E1F2", subText: "#1f2937" },
  communication: { name: "Communication", header: "#00796B", headerText: "#fff", sub: "#D5EFEC", subText: "#1f2937" },
};
const FRONTEND_DEV_2_COLUMNS = (() => {
  const at = FRONTEND_DEV_COLUMNS.findIndex(c => c.key === "overallRemarks");
  return [
    ...FRONTEND_DEV_COLUMNS.slice(0, at),
    { key: "productionFrontend", label: "Production Frontend", subLabel: "Rating (0-5)", group: FRONTEND_DEV_2_GROUPS.productionFrontend },
    { key: "productionFrontendRemarks", label: "Production Frontend Remarks", subLabel: "Remarks", group: FRONTEND_DEV_2_GROUPS.productionFrontend },
    { key: "communication", label: "Communication", subLabel: "Rating (0-5)", group: FRONTEND_DEV_2_GROUPS.communication },
    { key: "communicationRemarks", label: "Communication Remarks", subLabel: "Remarks", group: FRONTEND_DEV_2_GROUPS.communication },
    ...FRONTEND_DEV_COLUMNS.slice(at),
  ];
})();

// Programming with Problem Solving (DSA) 2.0 — a SEPARATE Interview App template (not a date
// split like Frontend 2.0), added 2026-12-09. PLACEHOLDER columns until a real submission is read
// via the temporary Candidate ID debug hook: section columns, Verdict Band cutoffs (new ones to
// be given) and Levels (blank for now) still to come.
const DSA_2_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
  { key: "levels", label: "Levels" },
];

// Same color-per-section treatment as FRONTEND_DEV_GROUPS above.
const DSA_GROUPS = {
  problem1Approach: { name: "Problem 1 Approach", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  problem1Code: { name: "Problem 1 Code", header: "#C55A11", headerText: "#fff", sub: "#FBE2D5", subText: "#1f2937" },
  problem2Approach: { name: "Problem 2 Approach", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  problem2Code: { name: "Problem 2 Code", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  complexityOptimisation: { name: "Complexity & Optimisation", header: "#7030A0", headerText: "#fff", sub: "#E8DAEF", subText: "#1f2937" },
  dsaTheory: { name: "DSA Theory", header: "#31859C", headerText: "#fff", sub: "#DAEEF3", subText: "#1f2937" },
  communication: { name: "Communication", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const DSA_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "problem1ApproachRating", label: "Problem 1 Approach", subLabel: "Rating (0-5)", group: DSA_GROUPS.problem1Approach },
  { key: "problem1ApproachRemarks", label: "Problem 1 Approach Remarks", subLabel: "Remarks", group: DSA_GROUPS.problem1Approach },
  { key: "problem1CodeRating", label: "Problem 1 Code", subLabel: "Rating (0-5)", group: DSA_GROUPS.problem1Code },
  { key: "problem1CodeRemarks", label: "Problem 1 Code Remarks", subLabel: "Remarks", group: DSA_GROUPS.problem1Code },
  { key: "problem2ApproachRating", label: "Problem 2 Approach", subLabel: "Rating (0-5)", group: DSA_GROUPS.problem2Approach },
  { key: "problem2ApproachRemarks", label: "Problem 2 Approach Remarks", subLabel: "Remarks", group: DSA_GROUPS.problem2Approach },
  { key: "problem2CodeRating", label: "Problem 2 Code", subLabel: "Rating (0-5)", group: DSA_GROUPS.problem2Code },
  { key: "problem2CodeRemarks", label: "Problem 2 Code Remarks", subLabel: "Remarks", group: DSA_GROUPS.problem2Code },
  { key: "complexityOptimisationRating", label: "Complexity & Optimisation", subLabel: "Rating (0-5)", group: DSA_GROUPS.complexityOptimisation },
  { key: "complexityOptimisationRemarks", label: "Complexity & Optimisation Remarks", subLabel: "Remarks", group: DSA_GROUPS.complexityOptimisation },
  { key: "dsaTheoryRating", label: "DSA Theory", subLabel: "Rating (0-5)", group: DSA_GROUPS.dsaTheory },
  { key: "dsaTheoryRemarks", label: "DSA Theory Remarks", subLabel: "Remarks", group: DSA_GROUPS.dsaTheory },
  { key: "communicationRating", label: "Communication", subLabel: "Rating (0-5)", group: DSA_GROUPS.communication },
  { key: "communicationRemarks", label: "Communication Remarks", subLabel: "Remarks", group: DSA_GROUPS.communication },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
  // Criteria given 2026-09-14 — see frontendDevLevel.
  { key: "levels", label: "Levels" },
];

// Software Engineering Fundamentals — added 2026-09-15, cloned from the DSA/Frontend Development
// table shape (double header: section name, Rating + Remarks under it) with this round's own
// section names. Rubric field mapping (domain keys, individual rating/remarks field ids inside
// the Interview App's payload) is UNCONFIRMED — no real completed submission checked yet, same
// starting point DSA and Frontend Development began at before their own dedicated row-fillers
// were built. Falls back to the generic fillRubricColumns label-derivation for now; a wrong/
// unconfirmed field key just renders "—", it won't show a fabricated number. Levels criteria
// also not given yet — column added ahead of the logic, deliberately left unpopulated.
const SWE_FUNDAMENTALS_GROUPS = {
  coreCsFundamentals: { name: "L1 — Core CS Fundamentals", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  sqlQueryTask: { name: "L1 — SQL Query Task", header: "#C55A11", headerText: "#fff", sub: "#FBE2D5", subText: "#1f2937" },
  oopConcepts: { name: "L2 — OOP Concepts", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  oopDesignTask: { name: "L2 — OOP Design Task", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  softwareDesignCleanCode: { name: "L3 — Software Design & Clean Code", header: "#7030A0", headerText: "#fff", sub: "#E8DAEF", subText: "#1f2937" },
  codeReviewExercise: { name: "L3 — Code Review Exercise", header: "#31859C", headerText: "#fff", sub: "#DAEEF3", subText: "#1f2937" },
  communication: { name: "Communication", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const SWE_FUNDAMENTALS_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "coreCsFundamentalsRating", label: "L1 — Core CS Fundamentals", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.coreCsFundamentals },
  { key: "coreCsFundamentalsRemarks", label: "L1 — Core CS Fundamentals Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.coreCsFundamentals },
  { key: "sqlQueryTaskRating", label: "L1 — SQL Query Task", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.sqlQueryTask },
  { key: "sqlQueryTaskRemarks", label: "L1 — SQL Query Task Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.sqlQueryTask },
  { key: "oopConceptsRating", label: "L2 — OOP Concepts", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.oopConcepts },
  { key: "oopConceptsRemarks", label: "L2 — OOP Concepts Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.oopConcepts },
  { key: "oopDesignTaskRating", label: "L2 — OOP Design Task", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.oopDesignTask },
  { key: "oopDesignTaskRemarks", label: "L2 — OOP Design Task Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.oopDesignTask },
  { key: "softwareDesignCleanCodeRating", label: "L3 — Software Design & Clean Code", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.softwareDesignCleanCode },
  { key: "softwareDesignCleanCodeRemarks", label: "L3 — Software Design & Clean Code Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.softwareDesignCleanCode },
  { key: "codeReviewExerciseRating", label: "L3 — Code Review Exercise", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.codeReviewExercise },
  { key: "codeReviewExerciseRemarks", label: "L3 — Code Review Exercise Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.codeReviewExercise },
  { key: "communicationRating", label: "Communication", subLabel: "Rating (0-5)", group: SWE_FUNDAMENTALS_GROUPS.communication },
  { key: "communicationRemarks", label: "Communication Remarks", subLabel: "Remarks", group: SWE_FUNDAMENTALS_GROUPS.communication },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
  // Criteria not given yet — column added ahead of the logic, deliberately left unpopulated (no
  // row builder sets a `levels` value) so it renders "—" until defined.
  { key: "levels", label: "Levels" },
];

// Backend Development — added 2026-09-15, cloned from the SWE Fundamentals/DSA/Frontend
// Development table shape with this round's own section names. Rubric field mapping is
// UNCONFIRMED — no real completed submission checked yet, same starting point every other bucket
// began at. Falls back to the generic fillRubricColumns label-derivation for now.
const BACKEND_GROUPS = {
  projectApiDeepDive: { name: "Project / API Deep-Dive", header: "#4472C4", headerText: "#fff", sub: "#DCE6F1", subText: "#1f2937" },
  l1BackendFoundations: { name: "L1 — Backend Foundations", header: "#C55A11", headerText: "#fff", sub: "#FBE2D5", subText: "#1f2937" },
  l1CrudEndpointTask: { name: "L1 — CRUD Endpoint Task", header: "#BF8F00", headerText: "#fff", sub: "#FFF2CC", subText: "#1f2937" },
  l2DatabaseAuth: { name: "L2 — Database & Auth", header: "#548235", headerText: "#fff", sub: "#E2EFDA", subText: "#1f2937" },
  l2DebugFixTask: { name: "L2 — Debug / Fix Task", header: "#7030A0", headerText: "#fff", sub: "#E8DAEF", subText: "#1f2937" },
  l3BackendAdvanced: { name: "L3 — Backend Advanced", header: "#31859C", headerText: "#fff", sub: "#DAEEF3", subText: "#1f2937" },
  l4ProductionBackend: { name: "L4 — Production Backend", header: "#833C00", headerText: "#fff", sub: "#FBE5D6", subText: "#1f2937" },
  communication: { name: "Communication", header: "#C00000", headerText: "#fff", sub: "#F2DCDB", subText: "#1f2937" },
};

const BACKEND_COLUMNS = [
  { key: "candidateId", label: "Candidate ID" },
  { key: "candidateName", label: "Candidate Name" },
  { key: "interviewDate", label: "Interview Date" },
  { key: "interviewStartTime", label: "Interview Start time" },
  { key: "panelistName", label: "Name of the Panelist" },
  { key: "recordingLink", label: "Interview Recording Link" },
  { key: "transcriptLink", label: "Transcript Link" },
  { key: "projectApiDeepDiveRating", label: "Project / API Deep-Dive", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.projectApiDeepDive },
  { key: "projectApiDeepDiveRemarks", label: "Project / API Deep-Dive Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.projectApiDeepDive },
  { key: "l1BackendFoundationsRating", label: "L1 — Backend Foundations", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l1BackendFoundations },
  { key: "l1BackendFoundationsRemarks", label: "L1 — Backend Foundations Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l1BackendFoundations },
  { key: "l1CrudEndpointTaskRating", label: "L1 — CRUD Endpoint Task", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l1CrudEndpointTask },
  { key: "l1CrudEndpointTaskRemarks", label: "L1 — CRUD Endpoint Task Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l1CrudEndpointTask },
  { key: "l2DatabaseAuthRating", label: "L2 — Database & Auth", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l2DatabaseAuth },
  { key: "l2DatabaseAuthRemarks", label: "L2 — Database & Auth Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l2DatabaseAuth },
  { key: "l2DebugFixTaskRating", label: "L2 — Debug / Fix Task", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l2DebugFixTask },
  { key: "l2DebugFixTaskRemarks", label: "L2 — Debug / Fix Task Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l2DebugFixTask },
  { key: "l3BackendAdvancedRating", label: "L3 — Backend Advanced", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l3BackendAdvanced },
  { key: "l3BackendAdvancedRemarks", label: "L3 — Backend Advanced Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l3BackendAdvanced },
  { key: "l4ProductionBackendRating", label: "L4 — Production Backend", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.l4ProductionBackend },
  { key: "l4ProductionBackendRemarks", label: "L4 — Production Backend Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.l4ProductionBackend },
  { key: "communicationRating", label: "Communication", subLabel: "Rating (0-5)", group: BACKEND_GROUPS.communication },
  { key: "communicationRemarks", label: "Communication Remarks", subLabel: "Remarks", group: BACKEND_GROUPS.communication },
  { key: "overallRemarks", label: "Overall Remarks" },
  { key: "finalScore", label: "Final Score ( out of 100 )" },
  { key: "interviewIntegrityScore", label: "Interview Integrity Score" },
  { key: "verdict", label: "Verdict Band" },
  { key: "status", label: "Status" },
  // Criteria not given yet — column added ahead of the logic, deliberately left unpopulated (no
  // row builder sets a `levels` value) so it renders "—" until defined.
  { key: "levels", label: "Levels" },
];

const INTERVIEW_TABLE_COLUMNS = {
  "A:NxtMock": { columns: NXTMOCK_COLUMNS, source: "the Dashboard via a service account" },
  "A:TR1": { columns: TR1_COLUMNS, source: "the Interview App" },
  "C:": { columns: BUCKET_C_COLUMNS, source: "the Interview App" },
  "B:TR1": { columns: BUCKET_B_TR1_COLUMNS, source: "the Interview App" },
  "B:TR2": { columns: BUCKET_B_TR2_COLUMNS, source: "the Interview App" },
  "FRONTEND:": { columns: FRONTEND_DEV_COLUMNS, source: "the Interview App" },
  "FRONTEND2:": { columns: FRONTEND_DEV_2_COLUMNS, source: "the Interview App" },
  "DSA2:": { columns: DSA_2_COLUMNS, source: "the Interview App" },
  "DSA:": { columns: DSA_COLUMNS, source: "the Interview App" },
  "SWE:": { columns: SWE_FUNDAMENTALS_COLUMNS, source: "the Interview App" },
  "BACKEND:": { columns: BACKEND_COLUMNS, source: "the Interview App" },
  "IRPL1:": { columns: IRP_L1_COLUMNS, source: "the Interview App" },
  "IRPGENAI:": { columns: IRP_GEN_AI_COLUMNS, source: "the Interview App" },
};

// Fixed-width columns (regardless of header length) with single-line truncated cells;
// click a truncated cell to see its full value in a popup. Shared by every Interviews
// table (and any added later) so a long header can't blow up the column width.
const INTERVIEW_COL_WIDTH = 170;

// Consecutive columns sharing the same group become one spanning header cell;
// ungrouped columns get a single header cell that spans both header rows.
function buildGroupedHeaderSegments(columns) {
  const segments = [];
  for (const col of columns) {
    const last = segments[segments.length - 1];
    if (col.group && last && last.group === col.group) last.cols.push(col);
    else segments.push({ group: col.group || null, cols: [col] });
  }
  return segments;
}

const INTERVIEW_PAGE_SIZE = 10;

function csvEscape(value) {
  const s = value === undefined || value === null ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Rating cells with a written descriptor (see fillRubricColumns) show it in a popup on
// click in the table, which a static CSV can't do — so the descriptor is appended inline
// to the score here instead, rather than being lost on export.
function csvCellValue(row, col) {
  const value = row[col.key];
  const descriptor = row._domainDescriptors?.[col.key];
  return descriptor ? `${value ?? ""} - ${descriptor}` : value;
}

function downloadCsv(filename, columns, rows) {
  const lines = [
    columns.map(c => csvEscape(c.label)).join(","),
    ...rows.map(r => columns.map(c => csvEscape(csvCellValue(r, c))).join(",")),
  ];
  // Excel doesn't reliably detect UTF-8 without a BOM and otherwise renders any non-ASCII
  // character (names, remarks, descriptors) as garbled mojibake — prepend one.
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Google-Sheets-style column filter: a funnel icon in the header opens a checklist of every
// distinct value present in that column; `selected === null` means "all" (no filter applied).
// Display-only: the Interview App's raw statuses come through lowercase with underscores
// ("scheduled", "partially_completed") next to our own "Cleared"/"Not Cleared" — show them all
// Title Case ("Partially Completed") so the Status column reads consistently. The underlying
// values (used by filters, counts, Overview) stay as-is.
const STATUS_DISPLAY_KEYS = new Set(["status", "finalStatus"]);
function formatStatusLabel(v) {
  return typeof v === "string" ? titleCaseKey(v.trim()) : v;
}

function StatusFilterHeader({ label, options, selected, onChange, thStyle, rowSpan, formatOption }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const isChecked = (v) => !selected || selected.has(v);
  const toggle = (v) => {
    const next = new Set(selected || options);
    if (next.has(v)) next.delete(v); else next.add(v);
    onChange(next.size === options.length ? null : next);
  };

  return (
    <th ref={ref} rowSpan={rowSpan} style={{ ...thStyle, position: thStyle.position || "relative" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
        <span>{label}</span>
        {/* Active = white filled funnel on a solid accent badge; a color change alone on the outline
            icon was invisible against the accent-tinted outcome headers. */}
        <button onClick={() => setOpen(o => !o)} title={selected ? `Filtered: ${selected.size} of ${options.length} shown` : "Filter"} style={{ background: selected ? C.accent : "none", border: "none", borderRadius: 4, cursor: "pointer", padding: selected ? 3 : 2, color: selected ? "#fff" : C.muted, display: "inline-flex", flexShrink: 0 }}>
          <svg width="11" height="11" viewBox="0 0 16 16" fill={selected ? "currentColor" : "none"}><path d="M2 3h12l-4.5 5.5V13l-3 1.5V8.5L2 3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>
        </button>
      </div>
      {open && (
        <div style={{ position: "absolute", top: "100%", left: 0, zIndex: 20, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.18)", padding: 8, minWidth: 170, textAlign: "left", textTransform: "none", letterSpacing: 0, fontWeight: 400 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
            <button onClick={() => onChange(null)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11, fontWeight: 700, padding: 0, fontFamily: "inherit" }}>Select all</button>
            <button onClick={() => onChange(new Set())} style={{ background: "none", border: "none", color: C.muted, cursor: "pointer", fontSize: 11, fontWeight: 700, padding: 0, fontFamily: "inherit" }}>Clear</button>
          </div>
          <div style={{ maxHeight: 200, overflowY: "auto" }}>
            {options.length === 0 ? (
              <div style={{ fontSize: 12, color: C.muted, padding: "4px 0" }}>No values yet</div>
            ) : options.map(opt => (
              <label key={opt} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "3px 0", cursor: "pointer", color: C.text }}>
                <input type="checkbox" checked={isChecked(opt)} onChange={() => toggle(opt)} />
                {formatOption ? formatOption(opt) : opt}
              </label>
            ))}
          </div>
        </div>
      )}
    </th>
  );
}

function InterviewDataTable({ columns, rows, source, exportLabel, canDelete, onRequestDelete, criteria, criteriaTitle }) {
  const [expanded, setExpanded] = useState(null); // { label, value } | null
  const [showCriteria, setShowCriteria] = useState(false);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [columnFilters, setColumnFilters] = useState({}); // { [colKey]: Set|null }; null/absent = all

  // Status/Final Status/Clearance Status, Verdict Band, and Levels all get the same
  // Google-Sheets-style checkbox filter — whichever of these keys are present in this bucket's
  // column set (not every bucket has all of them, e.g. only Frontend Development has Levels).
  const FILTERABLE_KEYS = ["status", "finalStatus", "verdict", "levels", "cohort"];
  const filterableCols = columns.filter(c => FILTERABLE_KEYS.includes(c.key));
  const filterOptionsByKey = Object.fromEntries(filterableCols.map(c => [
    c.key,
    [...new Set(rows.map(r => r[c.key]).filter(v => v !== undefined && v !== null && v !== ""))].sort(),
  ]));

  const searchLower = search.trim().toLowerCase();
  const searchedRows = searchLower
    ? rows.filter(r => columns.some(c => String(r[c.key] ?? "").toLowerCase().includes(searchLower)))
    : rows;
  const filteredRows = filterableCols.reduce((acc, c) => {
    const selected = columnFilters[c.key];
    return selected ? acc.filter(r => selected.has(r[c.key])) : acc;
  }, searchedRows);
  const activeFilterCols = filterableCols.filter(c => columnFilters[c.key]);

  useEffect(() => { setPage(1); }, [search, columnFilters]);

  const hasGroups = columns.some(c => c.group);
  const segments = hasGroups ? buildGroupedHeaderSegments(columns) : null;
  const totalPages = Math.max(1, Math.ceil(filteredRows.length / INTERVIEW_PAGE_SIZE));
  const clampedPage = Math.min(page, totalPages);
  const pageRows = filteredRows.slice((clampedPage - 1) * INTERVIEW_PAGE_SIZE, clampedPage * INTERVIEW_PAGE_SIZE);

  const thBase = { fontSize: 10, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", border: `1px solid ${C.border}`, padding: "8px 10px", textAlign: "left", color: C.muted, whiteSpace: "normal", lineHeight: 1.4 };
  const tdBase = { border: `1px solid ${C.border}`, padding: "8px 10px", width: INTERVIEW_COL_WIDTH, minWidth: INTERVIEW_COL_WIDTH, maxWidth: INTERVIEW_COL_WIDTH, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: C.text };

  // Freeze columns up through Candidate Name (Google-Sheets-style) so identifying info stays in
  // view while scrolling through the wide rubric section — every bucket's column set starts
  // candidateId, candidateName, ... so this works generically off whichever index that lands on
  // rather than a hardcoded count.
  const freezeCount = (() => {
    const idx = columns.findIndex(c => c.key === "candidateName");
    return idx === -1 ? 0 : idx + 1;
  })();
  const stickyStyle = (colIndex, bg) => colIndex < freezeCount ? {
    position: "sticky",
    left: colIndex * INTERVIEW_COL_WIDTH,
    // table-layout:fixed normally gets a frozen header cell's width from the <colgroup>, but that
    // sizing isn't reliable once position:sticky is also on the cell — a sticky header cell can
    // render narrower than its <col>, leaving a real blank void (not just a missing border line)
    // between it and the next sticky cell. Forcing the width explicitly here, same as tdBase does
    // for body cells, removes the ambiguity. This is what was actually causing the visible gap
    // between Candidate ID and Candidate Name on IRP L1 — other buckets have a Candidate Resume
    // column sandwiched between them, so the same gap fell on an already-blank cell and went
    // unnoticed there.
    width: INTERVIEW_COL_WIDTH,
    minWidth: INTERVIEW_COL_WIDTH,
    maxWidth: INTERVIEW_COL_WIDTH,
    zIndex: colIndex === freezeCount - 1 ? 3 : 2,
    background: bg,
    // A real border-right disappears while scrolling: the table uses border-collapse, which
    // merges each cell's border with its neighbor's and lets the (non-sticky, now-scrolling)
    // neighbor's edge win as it slides underneath. An inset box-shadow paints inside the cell's
    // own box instead of participating in that border-collapse resolution, so it stays put and
    // stays on top (it's not a real border, just a same-color band along the inside edge) —
    // combined with a soft drop shadow for depth on the actual freeze-pane boundary. Every other
    // frozen column gets the same inset-shadow treatment on its own right edge too (a plain,
    // border-colored one), since without it that boundary's real border vanishes the same way.
    boxShadow: colIndex === freezeCount - 1
      ? `inset -3px 0 0 0 ${C.accent}, 3px 0 6px rgba(0,0,0,0.25)`
      : `inset -1px 0 0 0 ${C.border}`,
  } : {};

  // Final Score, Interview Integrity Score, Verdict Band, Clearance Status, and Levels are the
  // columns someone actually scans a row for — the outcome, not the raw rubric inputs. Called out
  // with the app's accent color instead of the same flat gray as every other header so they don't
  // get lost among dozens of rubric columns.
  const OUTCOME_KEYS = ["finalScore", "interviewIntegrityScore", "verdict", "status", "finalStatus", "levels"];
  const renderUngroupedTh = (col, rowSpan, colIndex) => {
    const isOutcome = OUTCOME_KEYS.includes(col.key);
    const bg = isOutcome ? C.accentLight : C.surfaceAlt;
    const outcomeStyle = isOutcome ? { color: C.accentDark } : {};
    return filterableCols.some(c => c.key === col.key) ? (
      <StatusFilterHeader
        key={col.key}
        label={col.label}
        options={filterOptionsByKey[col.key]}
        selected={columnFilters[col.key] || null}
        onChange={(next) => setColumnFilters(f => ({ ...f, [col.key]: next }))}
        thStyle={{ ...thBase, background: bg, ...outcomeStyle, ...stickyStyle(colIndex, bg) }}
        rowSpan={rowSpan}
        formatOption={STATUS_DISPLAY_KEYS.has(col.key) ? formatStatusLabel : undefined}
      />
    ) : (
      <th key={col.key} rowSpan={rowSpan} style={{ ...thBase, background: bg, ...outcomeStyle, ...stickyStyle(colIndex, bg) }}>{col.label}</th>
    );
  };

  // Rows where feedback was submitted but status isn't "completed" — see _statusDataMismatch in
  // academyCommonFields. Surfaced here as a table-level summary (in addition to the per-row ⚠️ on
  // Clearance Status) so it's visible without scrolling/scanning every row.
  const mismatchNames = [...new Set(rows.filter(r => r._statusDataMismatch).map(r => r.candidateName || "Unknown"))];

  return (
    <>
      {mismatchNames.length > 0 && (
        <div style={{ marginBottom: 12, fontSize: 12, color: "#92400e", background: "#fef3c7", border: "1px solid #fcd34d", borderRadius: 7, padding: "10px 14px" }}>
          ⚠️ {mismatchNames.length} row{mismatchNames.length > 1 ? "s" : ""} {mismatchNames.length > 1 ? "have" : "has"} a status/data mismatch: {mismatchNames.join(", ")} — see the ⚠️ in the Status column for details.
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <div style={{ position: "relative", flex: "0 1 280px" }}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: C.muted }}><circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.4" /><path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search…"
            style={{ width: "100%", padding: `7px ${search ? 28 : 10}px 7px 30px`, fontSize: 12, border: `1px solid ${C.border}`, borderRadius: 7, fontFamily: "inherit", color: C.text, background: C.surface, boxSizing: "border-box" }}
          />
          {search && (
            <button onClick={() => setSearch("")} title="Clear search" style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, padding: 2 }}>✕</button>
          )}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {criteria && <Btn variant="secondary" size="sm" onClick={() => setShowCriteria(true)}>ⓘ Criteria</Btn>}
          <Btn variant="secondary" size="sm" onClick={() => downloadCsv(`${exportLabel || "interviews"}.csv`, columns, filteredRows)}>Export CSV</Btn>
        </div>
      </div>

      {/* Which column filters are on, visible even when the filtered column is scrolled off-screen. */}
      {activeFilterCols.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 12, fontSize: 12, color: C.accentDark, background: C.accentLight, border: `1px solid ${C.accent}`, borderRadius: 7, padding: "8px 12px" }}>
          <strong>Filtered:</strong>
          {activeFilterCols.map(c => (
            <span key={c.key} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.surface, border: `1px solid ${C.accent}`, borderRadius: 999, padding: "2px 4px 2px 10px" }}>
              {c.label} ({columnFilters[c.key].size} of {filterOptionsByKey[c.key].length})
              <button onClick={() => setColumnFilters(f => ({ ...f, [c.key]: null }))} title={`Clear ${c.label} filter`} style={{ background: "none", border: "none", cursor: "pointer", color: C.accentDark, fontSize: 12, padding: "0 4px", fontFamily: "inherit" }}>✕</button>
            </span>
          ))}
          <span style={{ color: C.muted }}>· {filteredRows.length} of {searchedRows.length} rows</span>
          <button onClick={() => setColumnFilters({})} style={{ marginLeft: "auto", background: "none", border: "none", color: C.red, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>✕ Clear all filters</button>
        </div>
      )}

      <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "auto" }}>
        <table style={{ borderCollapse: "collapse", fontSize: 12, tableLayout: "fixed" }}>
          <colgroup>
            {columns.map(col => <col key={col.key} style={{ width: INTERVIEW_COL_WIDTH }} />)}
            {canDelete && <col key="_actions" style={{ width: 52 }} />}
          </colgroup>
          <thead>
            {hasGroups ? (
              <>
                <tr>
                  {segments.map((seg, i) => seg.group ? (
                    <th key={i} colSpan={seg.cols.length} style={{ ...thBase, textAlign: "center", background: seg.group.header, color: seg.group.headerText, border: `1px solid ${seg.group.header}` }}>{seg.group.name}</th>
                  ) : renderUngroupedTh(seg.cols[0], 2, columns.findIndex(c => c.key === seg.cols[0].key)))}
                  {canDelete && <th rowSpan={2} style={{ ...thBase, textAlign: "center", background: C.surfaceAlt }} />}
                </tr>
                <tr>
                  {segments.filter(seg => seg.group).flatMap((seg, si) => seg.cols.map((col, ci) => (
                    <th key={`${si}-${ci}`} style={{ ...thBase, textAlign: "center", background: seg.group.sub, color: seg.group.subText }}>{col.subLabel || col.label}</th>
                  )))}
                </tr>
              </>
            ) : (
              <tr style={{ background: C.surfaceAlt }}>
                {columns.map((col, colIndex) => renderUngroupedTh(col, undefined, colIndex))}
                {canDelete && <th style={{ ...thBase, textAlign: "center", background: C.surfaceAlt }} />}
              </tr>
            )}
          </thead>
          <tbody>
            {filteredRows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (canDelete ? 1 : 0)} style={{ padding: "28px 12px", textAlign: "center", color: C.muted, fontSize: 12, border: `1px solid ${C.border}` }}>
                  {rows.length === 0 ? `No data yet — this will populate from ${source}.` : "No rows match your search/filter."}
                </td>
              </tr>
            ) : pageRows.map((row, i) => {
              const rowBg = i % 2 === 0 ? "#fff" : C.surfaceAlt;
              return (
              <tr key={row._docId ?? i} style={{ background: rowBg }}>
                {columns.map((col, colIndex) => {
                  const value = STATUS_DISPLAY_KEYS.has(col.key) ? formatStatusLabel(row[col.key]) : row[col.key];
                  const hasValue = value !== undefined && value !== null && value !== "";
                  // Interview Integrity Score shows just the number in the cell, but the
                  // underlying proctoring/compliance checks (what was actually flagged) are more
                  // useful than the bare score — clicking pops those up instead. Same idea for
                  // a Part Avg cell: the Interview App's written descriptor behind that rating
                  // is more useful than the bare number.
                  const details = col.key === "interviewIntegrityScore" ? row._integrityDetails : null;
                  const descriptor = row._domainDescriptors?.[col.key];
                  // TEMPORARY debug aid, 2026-12-09: clicking Candidate ID dumps the raw synced
                  // payload so DSA 2.0's templateName and rubric mapping can be confirmed. Remove
                  // once confirmed (only rows that set _rawDomainsDebug are affected).
                  const rawDomainsDebug = col.key === "candidateId" ? row._rawDomainsDebug : null;
                  const clickable = hasValue || !!details || !!descriptor || !!rawDomainsDebug;
                  // Data-mismatch warning: confirmed 2026-09-14 (Hitheesha, Frontend Development)
                  // that the Interview Coordinator App can leave a doc's feedbackSubmittedAt/
                  // domains/finalVerdict populated from an earlier attempt after the doc gets
                  // reused for a reschedule and the status later flips to something other than
                  // "completed" (e.g. no_show) — the scores/remarks shown may belong to that
                  // earlier attempt, not the current status. Flagged rather than hidden, since the
                  // data is often real and useful, just possibly mismatched to the wrong attempt.
                  // Shown once per row on the status/finalStatus (last) column.
                  const showMismatchWarning = (col.key === "status" || col.key === "finalStatus") && row._statusDataMismatch;
                  return (
                    <td
                      key={col.key}
                      style={{ ...tdBase, cursor: clickable ? "pointer" : "default", ...stickyStyle(colIndex, rowBg) }}
                      title={clickable ? "Click to view full entry" : undefined}
                      onClick={clickable ? () => setExpanded(
                        details ? { label: "Interview Integrity Details", value: formatIntegrityDetails(details) }
                        : descriptor ? { label: `${col.label} — Descriptor`, value: descriptor }
                        : rawDomainsDebug ? { label: "Candidate ID — DEBUG (raw synced payload)", value: JSON.stringify(rawDomainsDebug, null, 2) }
                        : { label: col.label, value }
                      ) : undefined}
                    >
                      {showMismatchWarning && (
                        <span
                          title="Status/data mismatch — click for details"
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpanded({
                              label: "Data Mismatch Warning",
                              value: `This interview is marked "${value}" but feedback was submitted on ${row._feedbackSubmittedAt}.\n\nThis looks like a data issue on the Interview Coordinator App's side — most likely this doc was reused for a reschedule and the earlier attempt's scores/remarks were never cleared when the status changed. The rubric data shown for this row may belong to that earlier attempt rather than the current one. Verify with the Interview Coordinator App team before trusting it.`,
                            });
                          }}
                          style={{ marginRight: 6, cursor: "pointer" }}
                        >⚠️</span>
                      )}
                      {hasValue ? value : "—"}
                    </td>
                  );
                })}
                {canDelete && (
                  <td style={{ ...tdBase, textAlign: "center", cursor: "pointer" }}>
                    <button
                      onClick={() => onRequestDelete(row)}
                      title="Delete this interview"
                      style={{ background: "none", border: "none", cursor: "pointer", padding: 4, color: C.muted, display: "inline-flex" }}
                      onMouseEnter={e => e.currentTarget.style.color = C.red}
                      onMouseLeave={e => e.currentTarget.style.color = C.muted}
                    >
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3 4.5h10M6.5 4.5V3a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.4a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    </button>
                  </td>
                )}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {filteredRows.length > 0 && totalPages > 1 && (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 14, padding: "0 2px" }}>
          <span style={{ fontSize: 12, color: C.muted }}>
            {(clampedPage - 1) * INTERVIEW_PAGE_SIZE + 1}–{Math.min(clampedPage * INTERVIEW_PAGE_SIZE, filteredRows.length)} of {filteredRows.length}
          </span>
          {/* Compact pager: first, last, and current ±1, with "…" for the gaps — listing every page
              overflowed the row once a bucket had 20+ pages. */}
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={clampedPage === 1}
              style={{ background: "none", border: "none", padding: "6px 10px", fontSize: 13, fontWeight: 500, cursor: clampedPage === 1 ? "default" : "pointer", color: clampedPage === 1 ? C.border : C.muted, fontFamily: "inherit" }}>
              ‹ Prev
            </button>
            {[...new Set([1, clampedPage - 1, clampedPage, clampedPage + 1, totalPages])]
              .filter(pg => pg >= 1 && pg <= totalPages)
              .sort((a, b) => a - b)
              .flatMap((pg, i, arr) => i > 0 && pg - arr[i - 1] > 1 ? [`gap-${pg}`, pg] : [pg])
              .map(pg => typeof pg === "string" ? (
                <span key={pg} style={{ minWidth: 24, textAlign: "center", fontSize: 13, color: C.muted }}>…</span>
              ) : (
                <button key={pg} onClick={() => setPage(pg)}
                  style={{ width: 32, height: 32, borderRadius: "50%", border: "none", background: pg === clampedPage ? C.accent : "none", fontSize: 13, fontWeight: 600, cursor: "pointer", color: pg === clampedPage ? "#fff" : C.muted, fontFamily: "inherit" }}>
                  {pg}
                </button>
              ))}
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={clampedPage === totalPages}
              style={{ background: "none", border: "none", padding: "6px 10px", fontSize: 13, fontWeight: 500, cursor: clampedPage === totalPages ? "default" : "pointer", color: clampedPage === totalPages ? C.border : C.muted, fontFamily: "inherit" }}>
              Next ›
            </button>
          </div>
        </div>
      )}

      {showCriteria && criteria && (
        <Modal title={`${criteriaTitle} — Criteria`} onClose={() => setShowCriteria(false)} width={640}>
          <InterviewCriteriaPanel criteria={criteria} />
        </Modal>
      )}

      {expanded && (
        <Modal title={expanded.label} onClose={() => setExpanded(null)}>
          <div style={{ fontSize: 13, color: C.text, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{expanded.value}</div>
        </Modal>
      )}
    </>
  );
}

// Bucket A / TR1 is the slot already labeled `source: "the Interview App"` —
// so that's where live Interview Coordinator data (Academy-prefixed
// templates) gets wired in below. Fed two ways, both writing into our own
// `interviews` Firestore collection so this listener reflects either
// instantly:
//  - Push: the Interview Coordinator App calls api/interview-feedback.js the
//    moment a status/feedback change happens.
//  - Pull: the "Sync Now" button calls api/ic-interviews.js, which reads
//    straight from the Interview Coordinator App's own Firestore (same
//    cross-project-read pattern the IOE Admin Portal uses) and backfills
//    anything not yet pushed.
// Per-problem/part rubric columns (Problem 1/2 ratings, DSA/Core CS Theory, JS/React/HTML
// breakdowns, etc.) aren't populated yet for any slot — that needs a confirmed mapping from
// the Interview Coordinator App's feedback.domains shape to these specific columns, still TBD.
// Only fields common to every round (candidate/schedule/panelist info, overall score, remarks,
// final status) are filled in from the synced data.

// Bucket A/B/C templates follow "Academy Bucket {A|B|C} TR{1|2}" (Bucket C's is bare "Academy
// Bucket C TR", no digit, since it has no TR1/TR2 split) — confirmed against real synced docs
// 2026-08-12. Previously every synced interview was hardcoded into the Bucket A / TR1 slot
// regardless of which bucket/round it actually belonged to, so Bucket B and C data (the only
// buckets the Interview Coordinator App had at the time) landed in a table with the wrong
// column schema.
//
// Frontend Development and DSA are NOT buckets at all — there's no "Bucket D"/"Bucket E" on
// the Interview Coordinator App's side, they're standalone templates whose name IS the full
// templateName value (confirmed 2026-08-31), matched directly rather than via the regex below.
const DIRECT_TEMPLATE_SLOTS = {
  "Frontend Development": "FRONTEND:",
  "Programming with Problem Solving (DSA)": "DSA:",
  // Exact templateName string given directly 2026-09-15, since verified correct against a real
  // synced doc (rows did appear, and the rubric mapping check succeeded).
  "Software Engineering Fundamentals": "SWE:",
  // Exact templateName string given directly 2026-09-15, NOT yet verified against a real synced
  // doc — if this table stays empty after a sync, check this string first.
  "Backend Development": "BACKEND:",
  // Exact templateName string given directly 2026-09-25, NOT yet verified against a real synced
  // doc — if this table stays empty after a sync, check this string first.
  "IRP L1 Human Interview": "IRPL1:",
};
// Frontend Development 2.0: both versions live under the one "Frontend Development" template in
// the Interview App, so they're split by Interview Date (scheduledDate, "YYYY-MM-DD") — on or after
// this date goes to the 2.0 table (given 2026-12-09). A doc with no date stays on v1.
const FRONTEND_V2_FROM = "2026-09-26";
// The slot an interview doc's row belongs to. Use this (not parseAcademySlot) for interview docs;
// parseAcademySlot alone only knows the template name, which can't tell the two Frontend versions apart.
function academySlotOf(iv) {
  const slot = parseAcademySlot(iv.templateName);
  if (slot === "FRONTEND:" && String(iv.scheduledDate || "") >= FRONTEND_V2_FROM) return "FRONTEND2:";
  return slot;
}
// Frontend Development 2.0 shares v1's eligibility list (decided 2026-12-09) — lists are uploaded
// against the "Frontend Development" template, which covers both versions.
function eligibilitySlotOf(slotKey) {
  return slotKey === "FRONTEND2:" ? "FRONTEND:" : slotKey;
}
// Overview: one row per eligibility list, so v1 + 2.0 are counted together under "Frontend
// Development" — otherwise a student interviewed in 2.0 would show as Pending in v1.
const STATS_SLOT_MEMBERS = { "FRONTEND:": ["FRONTEND:", "FRONTEND2:"] };

function parseAcademySlot(templateName) {
  const name = (templateName || "").trim();
  if (DIRECT_TEMPLATE_SLOTS[name]) return DIRECT_TEMPLATE_SLOTS[name];
  // IRP Gen AI's exact templateName hasn't been confirmed yet (2026-10-23), so it's matched
  // loosely — any name with "IRP" followed by "Gen AI"/"GenAI". Move it into
  // DIRECT_TEMPLATE_SLOTS once the real string is known.
  if (/\bIRP\b.*\bgen\s*-?\s*ai\b/i.test(name)) return "IRPGENAI:";
  // DSA 2.0's exact templateName isn't confirmed yet (2026-12-09) — matched loosely: "Problem
  // Solving" or "DSA" plus a "2" / "2.0" / "v2". The v1 name is an exact DIRECT_TEMPLATE_SLOTS
  // match above, so it never reaches here. Move into DIRECT_TEMPLATE_SLOTS once known.
  if (/(problem\s*solving|\bdsa\b)/i.test(name) && /(\b2(\.0)?\b|\bv\s*2\b)/i.test(name)) return "DSA2:";
  const m = /^Academy Bucket ([ABC])(?:\s+TR(\d)?)?\s*$/i.exec(name);
  if (!m) return null;
  const bucket = m[1].toUpperCase();
  const subTab = bucket === "C" ? "" : (m[2] ? `TR${m[2]}` : "");
  return `${bucket}:${subTab}`;
}

function academyCommonFields(iv) {
  return {
    // Firestore doc id (interviews/{id}) — carried on every row so a delete action always has a
    // concrete target, regardless of which bucket/row-builder produced the row. Underscore-
    // prefixed like every other internal-use-only field (_statusDataMismatch, _integrityDetails,
    // ...) so it never gets treated as a displayable column.
    _docId: iv.id,
    // The full raw synced doc (minus its own id field) — kept only so a delete action can restore
    // every original field via Undo, same as onUndoDelete does for exams. The built row above only
    // has display-shaped fields (label-derived rating columns, scaled scores, ...), not enough to
    // reconstruct the original doc.
    _rawDoc: (() => { const { id, ...rest } = iv; return rest; })(),
    // candidateUid (Academy's own student UID) was confirmed and added by the Interview App
    // team, 2026-08-28 — this column was previously mislabeled, showing the interview's own
    // doc id instead. iv.id kept as a fallback for docs synced before candidateUid existed.
    candidateId: iv.candidateUid || iv.id,
    candidateName: (iv.candidateName || "").trim(),
    candidateResume: "",
    interviewDate: iv.scheduledDate || "",
    interviewStartTime: iv.scheduledTime || "",
    // interviewerName was added by the Interview Coordinator App team, replacing email as
    // what's shown here — interviewerEmail is kept as a fallback for docs synced before that.
    panelistName: iv.interviewerName || iv.interviewerEmail || "",
    // meetingRecordingUrl/transcriptUrl were added by the Interview Coordinator App team
    // 2026-08-14, per our request (meetLink, the join link, was wrongly used here before).
    recordingLink: iv.meetingRecordingUrl || "",
    transcriptLink: iv.transcriptUrl || "",
    // Flags a row whose feedback was submitted (real scores/remarks exist) but whose current
    // status isn't "completed" — see the showMismatchWarning comment in InterviewDataTable for
    // how this was diagnosed (Hitheesha, Frontend Development, 2026-09-14). Partially completed
    // interviews are exempt: the Interview App lets another panelist resume them, so feedback
    // being submitted on a not-yet-completed interview is expected there (2026-10-26).
    _statusDataMismatch: !!iv.feedbackSubmittedAt && iv.status !== "completed" && !isPartialStatus(iv.status),
    _feedbackSubmittedAt: iv.feedbackSubmittedAt || "",
  };
}

// Bucket B/TR2 and Bucket C share an identical column schema (see BUCKET_B_TR2_COLUMNS /
// BUCKET_C_COLUMNS above), so they share one row builder.
function labelToFieldKey(label) {
  return (label || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
function groupNameToDomainKey(groupName) {
  return labelToFieldKey((groupName || "").replace(/^Part \d+:\s*/, ""));
}

// Fills every rubric column (any column with a `group`) on a row from the Interview Coordinator
// App's domains->cards structure. domainKey is derived from the column's group name (stripped of
// "Part N: ", lowercase, strip punctuation, join with "_") — confirmed exact for every bucket/
// round checked so far (Bucket B / TR1 and TR2). domain.domain_rating (a sibling of `cards`, NOT
// inside cards[0]) holds that part's average.
//
// The individual rating field key is NOT reliably derivable from the column label — confirmed by
// comparing real synced data against label-derivation for Bucket B / TR2, 2026-08-13: some fields
// match (e.g. "Approach & Reasoning" -> approach_reasoning) but several are abbreviated
// differently (e.g. "Technical Decisions & Trade-offs" -> technical_decisions, not
// technical_decisions_trade_offs; "Edge Cases & Correctness" -> edge_cases; "Failures /
// Limitations Reasoning" -> failures_reasoning). RUBRIC_FIELD_KEY_OVERRIDES below holds the
// confirmed exceptions; label-derivation is only a fallback for fields not yet checked against
// real data. Bucket C shares the exact same column labels/shape as Bucket B / TR2 so the same
// overrides are applied there too, but that's inferred from the shared shape, not independently
// confirmed — verify once Bucket C has a completed interview.
const RUBRIC_FIELD_KEY_OVERRIDES = {
  technicalDecisionsTradeoffs: "technical_decisions",
  failuresLimitationsReasoning: "failures_reasoning",
  edgeCasesCorrectness: "edge_cases",
};

// The manually-rated Interview Integrity Score — NOT domains.integrity.domain_rating (that's a
// separate 0-1 average of automated proctoring compliance checks; despite the similar name it's
// unrelated and can never reach a value like "5"). Confirmed via a live debug search of the raw
// feedback payload, 2026-08-13.
// Every decimal value shown on the Interviews tables (scores, averages, ratings) displays
// at most 2 digits after the point — raw values from the Interview App can carry far more
// precision than that. Non-numeric values (blank, remarks text) pass through unchanged.
function round2(raw) {
  if (raw === "" || raw === null || raw === undefined) return raw ?? "";
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : raw;
}

function integrityScore(iv) {
  return round2(iv.integrityScore ?? "");
}

// Bucket C's finalVerdict comes from the Interview App scored out of 5 — displayed here
// scaled to out of 10 to match the other buckets' scoring convention. Guards against null/""/
// undefined BEFORE calling Number() — confirmed 2026-09-14 that Number(null) is 0, which passes
// Number.isFinite, so a no-show/incomplete interview's null finalVerdict was scaling to a
// fabricated "0" instead of staying blank (same bug existed in every sibling scale function
// below until this fix).
function scaleOutOfFiveToTen(raw) {
  if (raw === "" || raw === null || raw === undefined) return raw ?? "";
  const n = Number(raw);
  return Number.isFinite(n) ? round2(n * 2) : raw;
}

// Bucket B / TR1's finalVerdict also comes from the Interview App scored out of 5 —
// displayed here scaled to out of 15 to match this round's scoring convention.
function scaleOutOfFiveToFifteen(raw) {
  if (raw === "" || raw === null || raw === undefined) return raw ?? "";
  const n = Number(raw);
  return Number.isFinite(n) ? round2(n * 3) : raw;
}

// Frontend Development and DSA's finalVerdict also comes from the Interview App scored out of
// 5 — displayed here scaled to out of 100.
function scaleOutOfFiveToHundred(raw) {
  if (raw === "" || raw === null || raw === undefined) return raw ?? "";
  const n = Number(raw);
  return Number.isFinite(n) ? round2(n * 20) : raw;
}

// Each template's Verdict Band cutoffs on the 0-100 Final Score, highest band first, plus the label
// for anything below the last cutoff. Single source for both the calculation (bandFromCutoffs)
// and the read-only Criteria panel on each Interviews tab, so the two can't drift apart.
// - Frontend Development / DSA: sheet formula given 2026-09-14,
//   =IF(AK2="","",IF(AK2>=80,"Strong Hire",IF(AK2>=65,"Medium Hire",IF(AK2>=50,"Low Hire","Reject"))))
// - SWE Fundamentals / Backend Development: Strong Hire >= 75, Medium Hire >= 60, Low Hire >= 45,
//   given 2026-09-15. The "Reject" label below 45 was first inferred from Frontend Development/DSA,
//   then confirmed 2026-11-12. Kept as separate entries even though the numbers match, so each
//   template's rule can change on its own.
// - IRP Gen AI: Strong Hire >= 70, Medium Hire >= 60, Low Hire >= 40, Rejected below 40, given
//   2026-10-25.
const VERDICT_CUTOFFS = {
  FRONTEND: { bands: [["Strong Hire", 80], ["Medium Hire", 65], ["Low Hire", 50]], below: "Reject" },
  FRONTEND2: { bands: [["Strong Hire", 80], ["Medium Hire", 65], ["Low Hire", 50]], below: "Reject" },
  DSA:      { bands: [["Strong Hire", 80], ["Medium Hire", 65], ["Low Hire", 50]], below: "Reject" },
  SWE:      { bands: [["Strong Hire", 75], ["Medium Hire", 60], ["Low Hire", 45]], below: "Reject" },
  BACKEND:  { bands: [["Strong Hire", 75], ["Medium Hire", 60], ["Low Hire", 45]], below: "Reject" },
  IRPGENAI: { bands: [["Strong Hire", 70], ["Medium Hire", 60], ["Low Hire", 40]], below: "Rejected" },
  // One-off Frontend Development exception, given 2026-12-07: the candidates listed in
  // FRONTEND_VERDICT_EXCEPTIONS were banded on 45/60/75 instead of Frontend's usual 50/65/80.
  // Riya's interview was 2026-09-28, so it applies on the Frontend Development 2.0 table.
  FRONTEND_EXCEPTION: { bands: [["Strong Hire", 75], ["Medium Hire", 60], ["Low Hire", 45]], below: "Reject" },
};
// Candidate IDs (candidateUid) that use VERDICT_CUTOFFS.FRONTEND_EXCEPTION — checked on both
// Frontend tables, so an entry works whichever version the interview falls in.
const FRONTEND_VERDICT_EXCEPTIONS = new Set([
  "391f75ec-28bf-49aa-81a8-df9576ad4474", // Riya
]);

// A blank Final Score stays blank rather than falling through to the lowest band.
function bandFromCutoffs(finalScore, { bands, below }) {
  if (finalScore === "" || finalScore === null || finalScore === undefined) return "";
  const n = Number(finalScore);
  if (!Number.isFinite(n)) return "";
  const hit = bands.find(([, min]) => n >= min);
  return hit ? hit[0] : below;
}

const verdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.FRONTEND);
const frontend2VerdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.FRONTEND2);
const dsaVerdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.DSA);
const sweVerdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.SWE);
const backendVerdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.BACKEND);
const irpGenAiVerdictBand = (finalScore) => bandFromCutoffs(finalScore, VERDICT_CUTOFFS.IRPGENAI);

// IRP Gen AI's Clearance Status, rule given 2026-10-28: Strong/Medium Hire -> Cleared, Low Hire/
// Rejected -> Not Cleared. Non-completed interviews pass the Interview App's raw status through
// (no_show, cancelled, ...); a completed one with no band yet shows "Completed" — both the same
// as academyOutcomeStatus, which can't be reused as-is since it spells the lowest band "Reject".
function irpGenAiClearanceStatus(iv, band) {
  if (iv.status !== "completed") return iv.status || "";
  if (band === "Strong Hire" || band === "Medium Hire") return "Cleared";
  if (band === "Low Hire" || band === "Rejected") return "Not Cleared";
  return "Completed";
}

// Bucket C's clearance status: an outcome already set by the Interview App (Shortlisted/
// Rejected) is relabeled to match our Cleared/Not Cleared wording; anything else that's
// come back completed without an outcome is decided by our own 70%-of-10 cutoff on the
// (already out-of-10) final score. Non-completed interviews pass their raw status through.
function bucketCClearanceStatus(iv) {
  if (iv.status !== "completed") return iv.status || "";
  const outcome = (iv.outcome || "").trim();
  if (outcome === "Shortlisted") return "Cleared";
  if (outcome === "Rejected") return "Not Cleared";
  const score = scaleOutOfFiveToTen(iv.finalVerdict);
  return Number.isFinite(score) && score >= 7 ? "Cleared" : "Not Cleared";
}

// Bucket B / TR1's clearance status: same relabeling + completed-without-outcome fallback as
// Bucket C, evaluated against the out-of-15 final score, cutoff at 70% of 15.
function bucketBTR1ClearanceStatus(iv) {
  if (iv.status !== "completed") return iv.status || "";
  const outcome = (iv.outcome || "").trim();
  if (outcome === "Shortlisted") return "Cleared";
  if (outcome === "Rejected") return "Not Cleared";
  const score = scaleOutOfFiveToFifteen(iv.finalVerdict);
  return Number.isFinite(score) && score >= 10.5 ? "Cleared" : "Not Cleared";
}

// Bucket B / TR2's clearance status: same relabeling + completed-without-outcome fallback as
// Bucket C, including the same out-of-5-to-out-of-10 scaling and 70%-of-10 cutoff.
function bucketBTR2ClearanceStatus(iv) {
  if (iv.status !== "completed") return iv.status || "";
  const outcome = (iv.outcome || "").trim();
  if (outcome === "Shortlisted") return "Cleared";
  if (outcome === "Rejected") return "Not Cleared";
  const score = scaleOutOfFiveToTen(iv.finalVerdict);
  return Number.isFinite(score) && score >= 7 ? "Cleared" : "Not Cleared";
}

// Flat 70% cutoff, given directly 2026-09-29 (applies uniformly regardless of old/new rubric
// version — no outcome/band override like the other buckets' clearance formulas). Non-completed
// interviews (no_show, cancelled, scheduled, ...) pass their raw iv.status through unchanged, same
// convention as every other bucket, instead of rendering blank like a genuinely missing score
// would. A completed interview with no Final Score yet shows "Completed" rather than guessing —
// changed from blank 2026-10-28 to match IRP Gen AI / academyOutcomeStatus.
function irpL1ClearanceStatus(iv) {
  if (iv.status !== "completed") return iv.status || "";
  if (iv.finalVerdict === undefined || iv.finalVerdict === null || iv.finalVerdict === "") return "Completed";
  return Number(iv.finalVerdict) >= 3.5 ? "Cleared" : "Not Cleared";
}

// Frontend Development / DSA's Clearance Status, rule given 2026-09-15: for a completed
// interview, Cleared/Not Cleared is derived from Verdict Band — Strong Hire/Medium Hire ->
// Cleared, Low Hire/Reject -> Not Cleared — rather than the Interview App's own
// overallRecommendation outcome (the earlier Shortlisted/Rejected relabeling this replaced).
// Non-completed statuses still pass through unchanged. A completed interview with no band yet
// (blank Final Score) falls back to "Completed" rather than guessing Cleared/Not Cleared.
function academyOutcomeStatus(iv, band) {
  if (iv.status !== "completed") return iv.status || "";
  if (band === "Strong Hire" || band === "Medium Hire") return "Cleared";
  if (band === "Low Hire" || band === "Reject") return "Not Cleared";
  return "Completed";
}

// Software Engineering Fundamentals', Backend Development's and Frontend Development's Status,
// rule given 2026-12-04 (SWE, Backend) and 2026-12-07 (Frontend): Strong/Medium/Low Hire ->
// Cleared, Reject -> Not Cleared. DSA keeps academyOutcomeStatus (Low Hire -> Not Cleared). Every other case shows the Interview App's own
// status as-is (no show, partially completed, etc.) — no separate "Completed" fallback (dropped
// 2026-12-04, asked).
function lowHireClearedStatus(iv, band) {
  if (iv.status === "completed") {
    if (band === "Strong Hire" || band === "Medium Hire" || band === "Low Hire") return "Cleared";
    if (band === "Reject") return "Not Cleared";
  }
  return iv.status || "";
}

function titleCaseKey(key) {
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// Exact question wording + order from the Interview Coordinator App's own integrity checklist UI
// (confirmed via screenshot, 2026-08-13) — field_gby0a is the one item without a semantic raw key
// (likely a form field added later via the app's builder, which auto-generates an ID instead of
// a name), matched by elimination since it's the only unmatched key against the only unmatched
// question ("Appropriate Dress Code & Professional Conduct").
const INTEGRITY_CHECK_LABELS = [
  ["camera_compliance", "Student camera is ON"],
  ["screen_sharing", "Screen sharing is enabled"],
  ["single_desktop", "Only one virtual desktop/workspace is in use"],
  ["browser_extensions", "Browser extensions are verified"],
  ["mobile_position", "Mobile is positioned correctly"],
  ["room_laptop_scan", "Room and laptop setup scan is completed"],
  ["bluetooth_compliance", "No Bluetooth/wireless audio devices are in use"],
  ["av_quality", "Audio and video quality is acceptable"],
  ["no_suspicious_behavior", "No suspicious behavior is observed"],
  ["field_gby0a", "Appropriate Dress Code & Professional Conduct"],
];

// Human-readable breakdown of the automated proctoring/compliance checks (domains.integrity) —
// shown in a popup when clicking the Interview Integrity Score cell, since the score alone
// doesn't say what was actually flagged.
function formatIntegrityDetails(integrity) {
  if (!integrity) return "No integrity details available.";
  const yesNo = (v) => (v === "1" ? "Yes" : v === "0" ? "No" : v);
  const known = new Set(INTEGRITY_CHECK_LABELS.map(([k]) => k));
  const lines = INTEGRITY_CHECK_LABELS
    .filter(([k]) => integrity[k] !== undefined)
    .map(([k, label]) => `${label}: ${yesNo(integrity[k])}`);
  // Any field not in the confirmed list (future/unseen checklist items) still shows, generically.
  const skip = new Set(["cards", "domain_rating", "integrity_remarks", ...known]);
  for (const [k, v] of Object.entries(integrity)) {
    if (!skip.has(k)) lines.push(`${titleCaseKey(k)}: ${yesNo(v)}`);
  }
  lines.push(`Overall Integrity Remarks: ${integrity.integrity_remarks || "—"}`);
  return lines.join("\n");
}

function fillRubricColumns(row, iv, columns) {
  const domains = iv.domains || {};
  for (const col of columns) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domain = domains[groupNameToDomainKey(col.group.name)] || {};
    if (/Avg$/.test(col.key)) {
      row[col.key] = round2(domain.domain_rating ?? "");
    } else {
      const fieldKey = RUBRIC_FIELD_KEY_OVERRIDES[col.key] || labelToFieldKey(col.label);
      row[col.key] = round2(domain.cards?.[0]?.[fieldKey] ?? "");
      // Confirmed with the Interview App team, 2026-08-25: each domain carries a self-contained
      // descriptors block mirroring its cards shape — domains.<id>.descriptors.cards[i].<fieldId>
      // holds the written rationale for domains.<id>.cards[i].<fieldId>'s rating, same field key.
      // Surfaced in a popup when clicking the cell (see InterviewDataTable).
      const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
      if (descriptor) {
        row._domainDescriptors = row._domainDescriptors || {};
        row._domainDescriptors[col.key] = descriptor;
      }
    }
  }
  return row;
}

// Frontend Development's domain shape, confirmed against a real completed submission,
// 2026-09-14 (via the temporary rawDomainsDebug hook on Candidate ID — see InterviewDataTable),
// turned out different enough from every other bucket that it needs its own row-filler rather
// than reusing fillRubricColumns:
//  - Domain keys DO match plain label-derivation (project_deep_dive, html_css, javascript,
//    react, machine_coding, debug) — that part of the generic approach held.
//  - The individual rating field inside cards[0] is an OPAQUE form-builder id with no semantic
//    relationship to the column label at all (not even abbreviated, unlike Bucket B/TR2's
//    overrides) — e.g. project_deep_dive's rating lives at cards[0].field_3eoh7, debug's at
//    cards[0].question. Since every domain here holds exactly one card/one field (no multi-field
//    averaging like Bucket B/TR1's Part 2), domain.domain_rating always equals that single
//    field's value anyway, so the rating itself is read from domain_rating directly — the opaque
//    field id below is only needed to look up that field's descriptor.
//  - Remarks are the real surprise: each domain's remarks text is a field living directly ON the
//    domain object (a sibling of `cards`/`domain_rating`), NOT nested inside cards[0] the way
//    fillRubricColumns assumes for every other bucket's remarks-adjacent fields. The key name
//    isn't consistent either — sometimes a semantic "domain_remarks" (debug), sometimes semantic
//    with a random suffix (react: domain_remarks_7seab, machineCoding: domain_remarks_wz845),
//    sometimes fully opaque (project_deep_dive: field_xgu0v, html_css: field_l8dsp, javascript:
//    field_p1aqs).
// These are field-builder ids, assigned once when the template field was created and stable
// across submissions of the same template (same reasoning already relied on for
// INTEGRITY_CHECK_LABELS' field_gby0a) — but confirmed against only ONE submission so far.
// Re-check against a second completed Frontend Development interview if one becomes available.
const FRONTEND_DEV_DOMAIN_KEYS = {
  projectDeepDive: "project_deep_dive", projectRemarks: "project_deep_dive",
  htmlCss: "html_css", htmlCssRemarks: "html_css",
  javascript: "javascript", javascriptRemarks: "javascript",
  react: "react", reactRemarks: "react",
  machineCoding: "machine_coding", machineCodingRemarks: "machine_coding",
  debug: "debug", debugRemarks: "debug",
};
const FRONTEND_DEV_RATING_FIELD_KEYS = {
  projectDeepDive: "field_3eoh7",
  htmlCss: "field_dbwbp",
  javascript: "field_kxtlr",
  react: "field_qva7z",
  machineCoding: "field_7ujo7",
  debug: "question",
};
const FRONTEND_DEV_REMARKS_FIELD_KEYS = {
  projectRemarks: "field_xgu0v",
  htmlCssRemarks: "field_l8dsp",
  javascriptRemarks: "field_p1aqs",
  reactRemarks: "domain_remarks_7seab",
  machineCodingRemarks: "domain_remarks_wz845",
  debugRemarks: "domain_remarks",
};
// Frontend Development's Levels tier, rule given 2026-09-14:
//   L4   if htmlCss >= 4 AND javascript >= 4 AND react >= 4 AND machineCoding >= 4
//   L3   else if react >= 3 AND machineCoding >= 3
//   L2   else if javascript >= 3
//   L1   else if htmlCss >= 3
//   Below L1  otherwise
// Blank if any of the four domain ratings is missing — checked explicitly against ""/null/
// undefined (not just falsy) since 0 is a real, valid rating.
function frontendDevLevel(row) {
  const vals = [row.htmlCss, row.javascript, row.react, row.machineCoding];
  if (vals.some(v => v === "" || v === null || v === undefined)) return "";
  const [htmlCss, javascript, react, machineCoding] = vals.map(Number);
  if (htmlCss >= 4 && javascript >= 4 && react >= 4 && machineCoding >= 4) return "L4";
  if (react >= 3 && machineCoding >= 3) return "L3";
  if (javascript >= 3) return "L2";
  if (htmlCss >= 3) return "L1";
  return "Below L1";
}

// Frontend Development 2.0's two extra sections, mapped from a real completed submission
// (Riya, 2026-09-28, via the temporary Candidate ID debug hook, 2026-12-09). Same pattern as
// v1: rating read from domain_rating, opaque field ids only for the descriptor. Overall Remarks
// also moved in 2.0 — see the "FRONTEND2:" row builder.
const FRONTEND_DEV_2_DOMAIN_KEYS = {
  ...FRONTEND_DEV_DOMAIN_KEYS,
  productionFrontend: "production_frontend", productionFrontendRemarks: "production_frontend",
  communication: "communication", communicationRemarks: "communication",
};
const FRONTEND_DEV_2_RATING_FIELD_KEYS = {
  ...FRONTEND_DEV_RATING_FIELD_KEYS,
  productionFrontend: "subject",
  communication: "question_rating",
};
const FRONTEND_DEV_2_REMARKS_FIELD_KEYS = {
  ...FRONTEND_DEV_REMARKS_FIELD_KEYS,
  productionFrontendRemarks: "domain_remarks",
  communicationRemarks: "domain_remarks",
};
// Frontend Development 2.0's Levels tier, rule given 2026-12-09 (interviews from 2026-09-26):
//   L4   htmlCss, javascript, react, machineCoding AND productionFrontend all >= 2.5
//   L3   else htmlCss, javascript, react AND machineCoding all >= 2.5
//   L2   else htmlCss AND javascript >= 2.5
//   L1   else htmlCss >= 2.5
//   Below L1  otherwise
// Communication is NOT part of it. Blank if any of the five ratings is missing.
function frontendDev2Level(row) {
  const vals = [row.htmlCss, row.javascript, row.react, row.machineCoding, row.productionFrontend];
  if (vals.some(v => v === "" || v === null || v === undefined)) return "";
  const [htmlCss, javascript, react, machineCoding, production] = vals.map(Number);
  if (htmlCss >= 2.5 && javascript >= 2.5 && react >= 2.5 && machineCoding >= 2.5 && production >= 2.5) return "L4";
  if (htmlCss >= 2.5 && javascript >= 2.5 && react >= 2.5 && machineCoding >= 2.5) return "L3";
  if (htmlCss >= 2.5 && javascript >= 2.5) return "L2";
  if (htmlCss >= 2.5) return "L1";
  return "Below L1";
}

const FRONTEND_DEV_V1_SPEC = {
  columns: FRONTEND_DEV_COLUMNS, domainKeys: FRONTEND_DEV_DOMAIN_KEYS,
  ratingFieldKeys: FRONTEND_DEV_RATING_FIELD_KEYS, remarksFieldKeys: FRONTEND_DEV_REMARKS_FIELD_KEYS,
  level: frontendDevLevel,
};
const FRONTEND_DEV_V2_SPEC = {
  columns: FRONTEND_DEV_2_COLUMNS, domainKeys: FRONTEND_DEV_2_DOMAIN_KEYS,
  ratingFieldKeys: FRONTEND_DEV_2_RATING_FIELD_KEYS, remarksFieldKeys: FRONTEND_DEV_2_REMARKS_FIELD_KEYS,
  level: frontendDev2Level,
};

function fillFrontendDevRubricColumns(row, iv, spec = FRONTEND_DEV_V1_SPEC) {
  const domains = iv.domains || {};
  for (const col of spec.columns) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domain = domains[spec.domainKeys[col.key]] || {};
    const remarksFieldKey = spec.remarksFieldKeys[col.key];
    if (remarksFieldKey) {
      row[col.key] = domain[remarksFieldKey] || "";
      continue;
    }
    row[col.key] = round2(domain.domain_rating ?? "");
    const fieldKey = spec.ratingFieldKeys[col.key];
    const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
    if (descriptor) {
      row._domainDescriptors = row._domainDescriptors || {};
      row._domainDescriptors[col.key] = descriptor;
    }
  }
  row.levels = spec.level(row);
  return row;
}

// DSA's domain shape, confirmed against a real completed submission, 2026-09-15 (via the
// temporary rawDomainsDebug hook on Candidate ID — see InterviewDataTable) — same structural
// pattern as Frontend Development above: domain keys match plain label-derivation, but the
// individual rating field inside cards[0] is an opaque form-builder id unrelated to the column
// label, and remarks live as a field directly on the domain object rather than nested inside
// cards[0]. Several opaque field ids are identical to Frontend Development's (field_dbwbp,
// field_kxtlr, field_qva7z, field_7ujo7, "question") — the Interview App's form builder appears
// to reuse ids across templates with parallel structure, not a mixup on our side.
// Communication has NO remarks field in the raw payload at all (not even an empty string, unlike
// e.g. problem_2_approach's blank field_p1aqs) — Communication Remarks stays permanently blank
// (DSA_REMARKS_FIELD_KEYS has no entry for it) unless the Interview App team adds one.
// Confirmed against only ONE submission so far — re-check if a second completed DSA interview
// surfaces something different.
const DSA_DOMAIN_KEYS = {
  problem1ApproachRating: "problem_1_approach", problem1ApproachRemarks: "problem_1_approach",
  problem1CodeRating: "problem_1_code", problem1CodeRemarks: "problem_1_code",
  problem2ApproachRating: "problem_2_approach", problem2ApproachRemarks: "problem_2_approach",
  problem2CodeRating: "problem_2_code", problem2CodeRemarks: "problem_2_code",
  complexityOptimisationRating: "complexity_optimisation", complexityOptimisationRemarks: "complexity_optimisation",
  dsaTheoryRating: "dsa_theory", dsaTheoryRemarks: "dsa_theory",
  communicationRating: "communication", communicationRemarks: "communication",
};
const DSA_RATING_FIELD_KEYS = {
  problem1ApproachRating: "field_3eoh7",
  problem1CodeRating: "field_dbwbp",
  problem2ApproachRating: "field_kxtlr",
  problem2CodeRating: "field_qva7z",
  complexityOptimisationRating: "field_7ujo7",
  dsaTheoryRating: "question",
  communicationRating: "field_9asr1",
};
const DSA_REMARKS_FIELD_KEYS = {
  problem1ApproachRemarks: "field_xgu0v",
  problem1CodeRemarks: "field_l8dsp",
  problem2ApproachRemarks: "field_p1aqs",
  problem2CodeRemarks: "domain_remarks_7seab",
  complexityOptimisationRemarks: "domain_remarks_wz845",
  dsaTheoryRemarks: "domain_remarks",
  // communicationRemarks intentionally absent — no known raw field to read (see comment above).
};
// DSA's Levels tier, rule given 2026-09-15:
//   L4        p1Approach>=4 AND p1Code>=4 AND p2Approach>=4 AND p2Code>=4 AND dsaTheory>=4
//   L3   else p2Code>=3 AND (75% * avg(p2Approach, p2Code) + 25% * dsaTheory) >= 3
//   L2   else p1Code>=3 AND (75% * avg(p1Approach, p1Code) + 25% * dsaTheory) >= 3
//   Below L2  otherwise
// Blank if any of the five domain ratings is missing — checked explicitly against ""/null/
// undefined (not just falsy) since 0 is a real, valid rating.
function dsaLevel(row) {
  const vals = [row.problem1ApproachRating, row.problem1CodeRating, row.problem2ApproachRating, row.problem2CodeRating, row.dsaTheoryRating];
  if (vals.some(v => v === "" || v === null || v === undefined)) return "";
  const [p1a, p1c, p2a, p2c, theory] = vals.map(Number);
  if (p1a >= 4 && p1c >= 4 && p2a >= 4 && p2c >= 4 && theory >= 4) return "L4";
  if (p2c >= 3 && 0.75 * ((p2a + p2c) / 2) + 0.25 * theory >= 3) return "L3";
  if (p1c >= 3 && 0.75 * ((p1a + p1c) / 2) + 0.25 * theory >= 3) return "L2";
  return "Below L2";
}

// Software Engineering Fundamentals' Levels tier, rule given 2026-09-17:
//   L3        coreCsFundamentals>=2.5 AND sqlQueryTask>=2.5 AND oopConcepts>=2.5 AND
//             oopDesignTask>=2.5 AND softwareDesignCleanCode>=2.5 AND codeReviewExercise>=2.5
//   L2   else coreCsFundamentals>=2.5 AND sqlQueryTask>=2.5 AND oopConcepts>=2.5 AND oopDesignTask>=2.5
//   L1   else coreCsFundamentals>=2.5 AND sqlQueryTask>=2.5
//   Below L1  otherwise
// Blank if any of the six domain ratings is missing — checked explicitly against ""/null/
// undefined (not just falsy) since 0 is a real, valid rating.
function sweLevel(row) {
  const vals = [
    row.coreCsFundamentalsRating, row.sqlQueryTaskRating, row.oopConceptsRating,
    row.oopDesignTaskRating, row.softwareDesignCleanCodeRating, row.codeReviewExerciseRating,
  ];
  if (vals.some(v => v === "" || v === null || v === undefined)) return "";
  const [coreCs, sql, oopConcepts, oopDesign, swDesign, codeReview] = vals.map(Number);
  if (coreCs >= 2.5 && sql >= 2.5 && oopConcepts >= 2.5 && oopDesign >= 2.5 && swDesign >= 2.5 && codeReview >= 2.5) return "L3";
  if (coreCs >= 2.5 && sql >= 2.5 && oopConcepts >= 2.5 && oopDesign >= 2.5) return "L2";
  if (coreCs >= 2.5 && sql >= 2.5) return "L1";
  return "Below L1";
}

function fillDsaRubricColumns(row, iv) {
  const domains = iv.domains || {};
  for (const col of DSA_COLUMNS) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domain = domains[DSA_DOMAIN_KEYS[col.key]] || {};
    if (col.key.endsWith("Remarks")) {
      const remarksFieldKey = DSA_REMARKS_FIELD_KEYS[col.key];
      row[col.key] = remarksFieldKey ? (domain[remarksFieldKey] || "") : "";
      continue;
    }
    row[col.key] = round2(domain.domain_rating ?? "");
    const fieldKey = DSA_RATING_FIELD_KEYS[col.key];
    const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
    if (descriptor) {
      row._domainDescriptors = row._domainDescriptors || {};
      row._domainDescriptors[col.key] = descriptor;
    }
  }
  row.levels = dsaLevel(row);
  return row;
}

// Software Engineering Fundamentals' domain shape, confirmed against a real completed
// submission, 2026-09-15 (via the temporary rawDomainsDebug hook on Candidate ID) — same
// structural pattern as Frontend Development/DSA above: domain keys match plain label-
// derivation, individual rating fields inside cards[0] are opaque form-builder ids, remarks
// live as a field directly on the domain object rather than nested inside cards[0].
// Rating field ids for the first six sections are IDENTICAL to Frontend Development/DSA's own
// (field_3eoh7, field_dbwbp, field_kxtlr, field_qva7z, field_7ujo7, "question") in the same
// position order — confirms the Interview App's form builder reuses ids across templates.
// Communication breaks that streak: its field id here is "subject", not Frontend Development/
// DSA's field_9asr1. Unlike DSA (which has no Communication remarks field at all), SWE's
// Communication DOES have one ("domain_remarks", empty in the checked submission but present).
// Overall Remarks is a third distinct shape: the overall_remarks domain's comment field is the
// opaque "field_gckbh" (Frontend Development uses a semantic "overall_feedback.domain_remarks",
// DSA a semantic "overall_remarks.domain_remarks") — empty in the checked submission, so this is
// inferred from its being the only candidate field there, not confirmed by an actual value yet.
// Confirmed against only ONE submission so far — re-check if a second surfaces something
// different, especially Overall Remarks and Communication Remarks (both empty/unconfirmed here).
const SWE_DOMAIN_KEYS = {
  coreCsFundamentalsRating: "l1_core_cs_fundamentals", coreCsFundamentalsRemarks: "l1_core_cs_fundamentals",
  sqlQueryTaskRating: "l1_sql_query_task", sqlQueryTaskRemarks: "l1_sql_query_task",
  oopConceptsRating: "l2_oop_concepts", oopConceptsRemarks: "l2_oop_concepts",
  oopDesignTaskRating: "l2_oop_design_task", oopDesignTaskRemarks: "l2_oop_design_task",
  softwareDesignCleanCodeRating: "l3_software_design_clean_code", softwareDesignCleanCodeRemarks: "l3_software_design_clean_code",
  codeReviewExerciseRating: "l3_code_review_exercise", codeReviewExerciseRemarks: "l3_code_review_exercise",
  communicationRating: "communication", communicationRemarks: "communication",
};
const SWE_RATING_FIELD_KEYS = {
  coreCsFundamentalsRating: "field_3eoh7",
  sqlQueryTaskRating: "field_dbwbp",
  oopConceptsRating: "field_kxtlr",
  oopDesignTaskRating: "field_qva7z",
  softwareDesignCleanCodeRating: "field_7ujo7",
  codeReviewExerciseRating: "question",
  communicationRating: "subject",
};
const SWE_REMARKS_FIELD_KEYS = {
  coreCsFundamentalsRemarks: "field_xgu0v",
  sqlQueryTaskRemarks: "field_l8dsp",
  oopConceptsRemarks: "field_p1aqs",
  oopDesignTaskRemarks: "domain_remarks_7seab",
  softwareDesignCleanCodeRemarks: "domain_remarks_wz845",
  codeReviewExerciseRemarks: "domain_remarks",
  communicationRemarks: "domain_remarks",
};
function fillSweRubricColumns(row, iv) {
  const domains = iv.domains || {};
  for (const col of SWE_FUNDAMENTALS_COLUMNS) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domain = domains[SWE_DOMAIN_KEYS[col.key]] || {};
    if (col.key.endsWith("Remarks")) {
      const remarksFieldKey = SWE_REMARKS_FIELD_KEYS[col.key];
      row[col.key] = remarksFieldKey ? (domain[remarksFieldKey] || "") : "";
      continue;
    }
    row[col.key] = round2(domain.domain_rating ?? "");
    const fieldKey = SWE_RATING_FIELD_KEYS[col.key];
    const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
    if (descriptor) {
      row._domainDescriptors = row._domainDescriptors || {};
      row._domainDescriptors[col.key] = descriptor;
    }
  }
  row.levels = sweLevel(row);
  return row;
}

// Backend Development's domain shape, confirmed against a real completed submission, 2026-09-15
// (via the temporary rawDomainsDebug hook on Candidate ID) — same structural pattern as every
// other bucket: domain keys match plain label-derivation, individual rating fields inside
// cards[0] are opaque form-builder ids, remarks live as a field directly on the domain object.
// Rating field ids for positions 1-6 are the same ids reused across every bucket so far
// (field_3eoh7, field_dbwbp, field_kxtlr, field_qva7z, field_7ujo7, "question"). Position 7
// (l4_production_backend) reuses "subject" — the same id SWE Fundamentals' 7th-position
// Communication used. Position 8 (communication, an extra section Backend has that others don't)
// gets a new id, field_n5acf.
// field_gckbh (Communication's remarks here) is now CONFIRMED to be a real remarks-type field —
// it was only inferred/unconfirmed when it turned up empty as SWE Fundamentals' Overall Remarks
// candidate; this submission has a real value ("Good communication") for it under a different
// domain, validating that inference after the fact (ids are evidently reused across
// domains/templates by field-creation slot, not tied to one semantic meaning).
// Overall Remarks here uses the plain semantic "domain_remarks" key WITH a real value present —
// matching DSA's convention, unlike Frontend Development's/SWE's differently-shaped equivalents.
const BACKEND_DOMAIN_KEYS = {
  projectApiDeepDiveRating: "project_api_deep_dive", projectApiDeepDiveRemarks: "project_api_deep_dive",
  l1BackendFoundationsRating: "l1_backend_foundations", l1BackendFoundationsRemarks: "l1_backend_foundations",
  l1CrudEndpointTaskRating: "l1_crud_endpoint_task", l1CrudEndpointTaskRemarks: "l1_crud_endpoint_task",
  l2DatabaseAuthRating: "l2_database_auth", l2DatabaseAuthRemarks: "l2_database_auth",
  l2DebugFixTaskRating: "l2_debug_fix_task", l2DebugFixTaskRemarks: "l2_debug_fix_task",
  l3BackendAdvancedRating: "l3_backend_advanced", l3BackendAdvancedRemarks: "l3_backend_advanced",
  l4ProductionBackendRating: "l4_production_backend", l4ProductionBackendRemarks: "l4_production_backend",
  communicationRating: "communication", communicationRemarks: "communication",
};
const BACKEND_RATING_FIELD_KEYS = {
  projectApiDeepDiveRating: "field_3eoh7",
  l1BackendFoundationsRating: "field_dbwbp",
  l1CrudEndpointTaskRating: "field_kxtlr",
  l2DatabaseAuthRating: "field_qva7z",
  l2DebugFixTaskRating: "field_7ujo7",
  l3BackendAdvancedRating: "question",
  l4ProductionBackendRating: "subject",
  communicationRating: "field_n5acf",
};
const BACKEND_REMARKS_FIELD_KEYS = {
  projectApiDeepDiveRemarks: "field_xgu0v",
  l1BackendFoundationsRemarks: "field_l8dsp",
  l1CrudEndpointTaskRemarks: "field_p1aqs",
  l2DatabaseAuthRemarks: "domain_remarks_7seab",
  l2DebugFixTaskRemarks: "domain_remarks_wz845",
  l3BackendAdvancedRemarks: "domain_remarks",
  l4ProductionBackendRemarks: "domain_remarks",
  communicationRemarks: "field_gckbh",
};

// Backend Development's Levels tier, rule given 2026-09-17:
//   L4        backendFoundations>=2.5 AND crudEndpointTask>=2.5 AND databaseAuth>=2.5 AND
//             debugFixTask>=2.5 AND backendAdvanced>=2.5 AND productionBackend>=2.5
//   L3   else backendFoundations>=2.5 AND crudEndpointTask>=2.5 AND databaseAuth>=2.5 AND
//             debugFixTask>=2.5 AND backendAdvanced>=2.5
//   L2   else backendFoundations>=2.5 AND crudEndpointTask>=2.5 AND databaseAuth>=2.5 AND debugFixTask>=2.5
//   L1   else backendFoundations>=2.5 AND crudEndpointTask>=2.5
//   Below L1  otherwise
// Blank if any of the six domain ratings is missing (including productionBackend, even though
// L1-L3 don't check it directly — the blank rule spans all six per the given criteria) —
// checked explicitly against ""/null/undefined (not just falsy) since 0 is a real, valid rating.
function backendLevel(row) {
  const vals = [
    row.l1BackendFoundationsRating, row.l1CrudEndpointTaskRating, row.l2DatabaseAuthRating,
    row.l2DebugFixTaskRating, row.l3BackendAdvancedRating, row.l4ProductionBackendRating,
  ];
  if (vals.some(v => v === "" || v === null || v === undefined)) return "";
  const [foundations, crud, dbAuth, debugFix, advanced, production] = vals.map(Number);
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5 && advanced >= 2.5 && production >= 2.5) return "L4";
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5 && advanced >= 2.5) return "L3";
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5) return "L2";
  if (foundations >= 2.5 && crud >= 2.5) return "L1";
  return "Below L1";
}

function fillBackendRubricColumns(row, iv) {
  const domains = iv.domains || {};
  for (const col of BACKEND_COLUMNS) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domain = domains[BACKEND_DOMAIN_KEYS[col.key]] || {};
    if (col.key.endsWith("Remarks")) {
      const remarksFieldKey = BACKEND_REMARKS_FIELD_KEYS[col.key];
      row[col.key] = remarksFieldKey ? (domain[remarksFieldKey] || "") : "";
      continue;
    }
    row[col.key] = round2(domain.domain_rating ?? "");
    const fieldKey = BACKEND_RATING_FIELD_KEYS[col.key];
    const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
    if (descriptor) {
      row._domainDescriptors = row._domainDescriptors || {};
      row._domainDescriptors[col.key] = descriptor;
    }
  }
  row.levels = backendLevel(row);
  return row;
}

// IRP Gen AI's domain keys haven't been checked against a real submission yet (2026-10-23), so
// each section's domain is found by a keyword in its key rather than an exact name — IRP L1 showed
// the Interview App doesn't always use the label-derived key (Communication was
// "communication_skills"). Remarks: domain_remarks if present, otherwise the section's one
// free-text field (IRP L1's parts kept theirs under an opaque "field_xxxxx" key).
const IRP_GEN_AI_DOMAIN_MATCHERS = {
  project: /project/,
  concept: /concept/,
  dsa: /dsa/,
  communication: /communication/,
};
function findIrpGenAiDomain(domains, groupId) {
  const key = Object.keys(domains).find(k => IRP_GEN_AI_DOMAIN_MATCHERS[groupId].test(k));
  return key ? domains[key] || {} : {};
}
function sectionRemarks(domain) {
  if (domain.domain_remarks) return domain.domain_remarks;
  const freeText = Object.entries(domain).find(([k, v]) => /^field_/.test(k) && typeof v === "string");
  return freeText ? freeText[1] : "";
}
function fillIrpGenAiRubricColumns(row, iv) {
  const domains = iv.domains || {};
  for (const [groupId, group] of Object.entries(IRP_GEN_AI_GROUPS)) {
    const domain = findIrpGenAiDomain(domains, groupId);
    for (const col of IRP_GEN_AI_COLUMNS) {
      if (col.group !== group || row[col.key] !== undefined) continue;
      row[col.key] = col.key.endsWith("Remarks") ? sectionRemarks(domain) : round2(domain.domain_rating ?? "");
    }
  }
  return row;
}

// IRP L1's domain shape confirmed against a real synced submission, 2026-09-29 (via the temporary
// rawDomainsDebug hook on Candidate ID, since removed). Findings that differ from the generic
// fillRubricColumns convention:
// - Domain keys for Part 1/2/3 DO match plain label-derivation (groupNameToDomainKey), but
//   Communication's real domain key is "communication_skills", not the derived "communication" —
//   see IRP_L1_DOMAIN_KEY_OVERRIDES.
// - Every criterion field inside cards[0] matches label-derivation exactly (labelToFieldKey) —
//   confirmed for all 10 Part 1/2/3 criteria.
// - Part N Remarks has no semantic domain_remarks field the way Communication/Overall Remarks do —
//   Part 1/2/3 each carry one opaque sibling field alongside cards/descriptors instead
//   (see IRP_L1_PART_REMARKS_FIELD_KEYS). Communication Remarks and Overall Remarks DO use the
//   plain semantic domain_remarks key, same convention as DSA/Backend.
// Only confirmed against one submission so far (and Communication was entirely unscored on it) —
// re-verify if a second completed IRP L1 interview surfaces something different.
const IRP_L1_DOMAIN_KEY_OVERRIDES = {
  Communication: "communication_skills",
};
const IRP_L1_PART_REMARKS_FIELD_KEYS = {
  part1Remarks: "field_8r9l6",
  part2Remarks: "field_c88gn",
  part3Remarks: "field_m9e2c",
};
function fillIrpL1RubricColumns(row, iv) {
  const domains = iv.domains || {};
  for (const col of IRP_L1_COLUMNS) {
    if (!col.group || row[col.key] !== undefined) continue;
    const domainKey = IRP_L1_DOMAIN_KEY_OVERRIDES[col.group.name] || groupNameToDomainKey(col.group.name);
    const domain = domains[domainKey] || {};
    if (/Avg$/.test(col.key) || col.key === "communicationRating") {
      row[col.key] = round2(domain.domain_rating ?? "");
    } else if (IRP_L1_PART_REMARKS_FIELD_KEYS[col.key]) {
      row[col.key] = domain[IRP_L1_PART_REMARKS_FIELD_KEYS[col.key]] || "";
    } else if (col.key.endsWith("Remarks")) {
      row[col.key] = domain.domain_remarks || "";
    } else {
      const fieldKey = labelToFieldKey(col.label);
      row[col.key] = round2(domain.cards?.[0]?.[fieldKey] ?? "");
      // Same descriptors convention as every other bucket — written rationale behind a rating,
      // shown in a popup on click (see InterviewDataTable).
      const descriptor = domain.descriptors?.cards?.[0]?.[fieldKey];
      if (descriptor) {
        row._domainDescriptors = row._domainDescriptors || {};
        row._domainDescriptors[col.key] = descriptor;
      }
    }
  }
  return row;
}

const ACADEMY_ROW_BUILDERS = {
  // Bucket A currently has no live data from the Interview Coordinator App and an unconfirmed
  // rubric naming convention (its groups don't follow the "Part N: ..." pattern used elsewhere) —
  // left blank rather than guessed.
  "A:TR1": (iv) => ({
    ...academyCommonFields(iv),
    codingProblemAsked: "",
    p1ProblemSolvingRating: "", p1ProblemSolvingRemarks: "",
    p1CodeImplementationRating: "", p1CodeImplementationRemarks: "",
    p2ProblemSolvingRating: "", p2ProblemSolvingRemarks: "",
    p2CodeImplementationRating: "", p2CodeImplementationRemarks: "",
    dsaTheoryQ1: "", dsaTheoryQ1Remarks: "",
    coreCsTheoryQ1: "", coreCsTheoryQ1Remarks: "",
    overallComments: iv.remarks || "",
    totalScore: round2(iv.finalVerdict ?? ""),
    finalStatus: iv.status === "completed" ? (iv.outcome || "Completed") : (iv.status || ""),
  }),
  "B:TR1": (iv) => fillRubricColumns({
    ...academyCommonFields(iv),
    finalScore: scaleOutOfFiveToFifteen(iv.finalVerdict),
    interviewIntegrityScore: integrityScore(iv),
    _integrityDetails: iv.domains?.integrity || null,
    status: bucketBTR1ClearanceStatus(iv),
  }, iv, BUCKET_B_TR1_COLUMNS),
  "B:TR2": (iv) => fillRubricColumns({
    ...academyCommonFields(iv),
    overallRemarks: iv.remarks || "",
    finalScore: scaleOutOfFiveToTen(iv.finalVerdict),
    interviewIntegrityScore: integrityScore(iv),
    _integrityDetails: iv.domains?.integrity || null,
    status: bucketBTR2ClearanceStatus(iv),
  }, iv, BUCKET_B_TR2_COLUMNS),
  "C:": (iv) => fillRubricColumns({
    ...academyCommonFields(iv),
    overallRemarks: iv.remarks || "",
    finalScore: scaleOutOfFiveToTen(iv.finalVerdict),
    interviewIntegrityScore: integrityScore(iv),
    _integrityDetails: iv.domains?.integrity || null,
    status: bucketCClearanceStatus(iv),
  }, iv, BUCKET_C_COLUMNS),
  // Rubric rating/remarks mapping confirmed against a real completed submission, 2026-09-14 —
  // see fillFrontendDevRubricColumns for what's different about this bucket's domain shape.
  "FRONTEND:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict);
    const common = academyCommonFields(iv);
    const band = FRONTEND_VERDICT_EXCEPTIONS.has(common.candidateId)
      ? bandFromCutoffs(finalScore, VERDICT_CUTOFFS.FRONTEND_EXCEPTION)
      : verdictBand(finalScore);
    // Verdict Band and Levels are both trust-sensitive derived judgments (hire recommendation /
    // skill tier) — for a row flagged _statusDataMismatch (feedback submitted but status isn't
    // "completed", see academyCommonFields), don't compute either from data that may belong to a
    // different attempt. Final Score and Clearance Status still show their raw values regardless.
    const row = fillFrontendDevRubricColumns({
      ...common,
      // Unlike every other bucket, Frontend Development's overall comment isn't in the flat
      // feedback.comments field (iv.remarks) — confirmed 2026-09-14 it comes back empty there for
      // a real completed submission that DID have an overall comment, sitting instead in
      // domains.overall_feedback.domain_remarks. iv.remarks kept as a fallback in case some
      // submissions do populate the flat field.
      overallRemarks: iv.domains?.overall_feedback?.domain_remarks || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: common._statusDataMismatch ? "" : band,
      status: lowHireClearedStatus(iv, band),
    }, iv);
    if (common._statusDataMismatch) row.levels = "";
    return row;
  },
  // Frontend Development 2.0 (interviews from FRONTEND_V2_FROM, same template) — same Verdict
  // Band cutoffs, exception list and Status rule as v1, but its own columns and Levels
  // (FRONTEND_DEV_V2_SPEC). Overall Remarks moved in 2.0: confirmed 2026-12-09 at
  // domains.overall_remarks.domain_remarks (v1's overall_feedback kept as a fallback).
  "FRONTEND2:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict);
    const common = academyCommonFields(iv);
    const band = FRONTEND_VERDICT_EXCEPTIONS.has(common.candidateId)
      ? bandFromCutoffs(finalScore, VERDICT_CUTOFFS.FRONTEND_EXCEPTION)
      : frontend2VerdictBand(finalScore);
    // Same _statusDataMismatch handling as "FRONTEND:".
    const row = fillFrontendDevRubricColumns({
      ...common,
      overallRemarks: iv.domains?.overall_remarks?.domain_remarks || iv.domains?.overall_feedback?.domain_remarks || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: common._statusDataMismatch ? "" : band,
      status: lowHireClearedStatus(iv, band),
    }, iv, FRONTEND_DEV_V2_SPEC);
    if (common._statusDataMismatch) row.levels = "";
    return row;
  },
  // Rubric rating/remarks mapping confirmed against a real completed submission, 2026-09-15 —
  // see fillDsaRubricColumns for what's different about this bucket's domain shape. Levels
  // (dsaLevel) uses its own DSA-specific criteria given 2026-09-15 — NOT the same rule as
  // Frontend Development's frontendDevLevel, don't assume the two stay in sync.
  // PLACEHOLDER (2026-12-09) — common fields only until DSA 2.0's sections are mapped from a real
  // submission. Verdict Band blank until its cutoffs are given; Levels blank for now (asked).
  "DSA2:": (iv) => {
    const common = academyCommonFields(iv);
    return {
      ...common,
      // TEMPORARY debug field, 2026-12-09 — see rawDomainsDebug in InterviewDataTable. Remove once
      // DSA 2.0's templateName and rubric field mapping are confirmed.
      _rawDomainsDebug: { templateName: iv.templateName, programName: iv.programName, scheduledDate: iv.scheduledDate, status: iv.status, finalVerdict: iv.finalVerdict ?? null, domains: iv.domains || null },
      overallRemarks: iv.domains?.overall_remarks?.domain_remarks || iv.remarks || "",
      finalScore: scaleOutOfFiveToHundred(iv.finalVerdict),
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: "",
      status: lowHireClearedStatus(iv, ""),
      levels: "",
    };
  },
  "DSA:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict);
    const band = dsaVerdictBand(finalScore);
    const common = academyCommonFields(iv);
    // See the matching comment in "FRONTEND:" — don't compute Verdict Band or Levels for a row
    // flagged _statusDataMismatch.
    const row = fillDsaRubricColumns({
      ...common,
      // Unlike the flat feedback.comments field (iv.remarks), which came back empty on a real
      // completed submission that DID have an overall comment — that text sits instead in
      // domains.overall_remarks.domain_remarks (DSA's own domain key; Frontend Development's
      // equivalent is a differently-named "overall_feedback"). iv.remarks kept as a fallback.
      overallRemarks: iv.domains?.overall_remarks?.domain_remarks || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: common._statusDataMismatch ? "" : band,
      status: academyOutcomeStatus(iv, band),
    }, iv);
    if (common._statusDataMismatch) row.levels = "";
    return row;
  },
  // Rubric rating/remarks mapping confirmed against a real completed submission, 2026-09-15 —
  // see fillSweRubricColumns for what's different about this bucket's domain shape. Verdict Band
  // uses its own SWE-specific cutoffs (sweVerdictBand), given 2026-09-15 — NOT the same cutoffs
  // as Frontend Development/DSA's verdictBand, don't assume the two stay in sync. Status uses
  // its own lowHireClearedStatus (Strong/Medium/Low Hire -> Cleared, Reject -> Not Cleared, changed
  // 2026-12-04 from the shared academyOutcomeStatus). Levels (sweLevel) uses its
  // own criteria given 2026-09-17 — NOT the same rule as Frontend Development's frontendDevLevel
  // or DSA's dsaLevel.
  "SWE:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict);
    const band = sweVerdictBand(finalScore);
    const common = academyCommonFields(iv);
    // See the matching comment in "FRONTEND:" — don't compute Verdict Band or Levels for a row
    // flagged _statusDataMismatch.
    const row = fillSweRubricColumns({
      ...common,
      // The flat feedback.comments field (iv.remarks) is unpopulated on the one submission
      // checked so far — same pattern as Frontend Development/DSA. domains.overall_remarks.
      // field_gckbh is the only candidate field there, but it was also empty in that submission,
      // so this mapping is inferred from structure, not confirmed by an actual value yet.
      overallRemarks: iv.domains?.overall_remarks?.field_gckbh || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: common._statusDataMismatch ? "" : band,
      status: lowHireClearedStatus(iv, band),
    }, iv);
    if (common._statusDataMismatch) row.levels = "";
    return row;
  },
  // Rubric rating/remarks mapping confirmed against a real completed submission, 2026-09-15 —
  // see fillBackendRubricColumns for what's different about this bucket's domain shape. Verdict
  // Band uses backendVerdictBand (own cutoffs, given 2026-09-15). Levels (backendLevel) uses its
  // own criteria given 2026-09-17 — NOT the same rule as any other bucket's Levels function.
  "BACKEND:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict);
    const band = backendVerdictBand(finalScore);
    const common = academyCommonFields(iv);
    // See the matching comment in "FRONTEND:" — don't compute Verdict Band or Levels for a row
    // flagged _statusDataMismatch.
    const row = fillBackendRubricColumns({
      ...common,
      // Confirmed 2026-09-15: unlike Frontend Development/SWE, Backend Development's overall
      // comment is at the plain semantic domains.overall_remarks.domain_remarks key, WITH a real
      // value present (not empty) — matching DSA's convention. iv.remarks kept as a fallback.
      overallRemarks: iv.domains?.overall_remarks?.domain_remarks || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: common._statusDataMismatch ? "" : band,
      status: lowHireClearedStatus(iv, band),
    }, iv);
    if (common._statusDataMismatch) row.levels = "";
    return row;
  },
  // Rubric rating/remarks mapping confirmed against a real completed submission, 2026-09-29 — see
  // fillIrpL1RubricColumns for what's different about this bucket's domain shape. Final Score is
  // shown as-is from the app (no weighting formula defined for old vs. new rubric yet); Clearance
  // Status uses a flat 70% cutoff via irpL1ClearanceStatus, given directly 2026-09-29.
  "IRPL1:": (iv) => fillIrpL1RubricColumns({
    ...academyCommonFields(iv),
    // Confirmed 2026-09-29: like DSA/Backend, the real overall comment lives at the plain semantic
    // domains.overall_remarks.domain_remarks key. Some imported IRP L1 docs also have iv.remarks
    // holding a bookkeeping note ("Old interview | pre-Communication...") added during import to
    // mark which interviews predate the Communication section/new weightage — that's never real
    // feedback text, so it's excluded from the iv.remarks fallback rather than shown as-is.
    overallRemarks: iv.domains?.overall_remarks?.domain_remarks
      || (/^Old interview\b/i.test((iv.remarks || "").trim()) ? "" : (iv.remarks || "")),
    // Shown as-is from the Interview App, not scaled/recomputed — old vs. new rubric weightage
    // hasn't been defined, so there's no formula to apply yet (see the earlier discussion on
    // this). iv.finalVerdict is the same raw field every other bucket scales; here it's passed
    // through untouched.
    finalScore: round2(iv.finalVerdict ?? ""),
    interviewIntegrityScore: integrityScore(iv),
    _integrityDetails: iv.domains?.integrity || null,
    status: irpL1ClearanceStatus(iv),
  }, iv),
  // Final Score comes from the Interview App out of 5, shown out of 100 (given 2026-10-25);
  // Clearance Status is a hire band on that score — see irpGenAiClearanceStatus.
  "IRPGENAI:": (iv) => {
    const finalScore = scaleOutOfFiveToHundred(iv.finalVerdict ?? "");
    const band = irpGenAiVerdictBand(finalScore);
    return fillIrpGenAiRubricColumns({
      ...academyCommonFields(iv),
      overallRemarks: iv.domains?.overall_remarks?.domain_remarks || iv.remarks || "",
      finalScore,
      interviewIntegrityScore: integrityScore(iv),
      _integrityDetails: iv.domains?.integrity || null,
      verdict: band,
      status: irpGenAiClearanceStatus(iv, band),
    }, iv);
  },
};

// Read-only criteria shown by the "Criteria" button on each Interviews tab, keyed like
// ACADEMY_ROW_BUILDERS. Verdict cutoffs come straight from VERDICT_CUTOFFS (the same table the
// calculation uses); the Clearance/Levels wording mirrors the matching *ClearanceStatus / *Level
// functions above — update the text here whenever one of those rules changes. Bucket B and C are
// left out on purpose (asked 2026-11-12).
const HIRE_BAND_CLEARANCE = (cut) => `Completed interview: ${cut.bands[0][0]} or ${cut.bands[1][0]} → Cleared; ${cut.bands[2][0]} or ${cut.below} → Not Cleared. Completed but no Final Score yet → "Completed".`;
const INTERVIEW_CRITERIA = {
  "FRONTEND:": {
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.FRONTEND,
    blankOnMismatch: true,
    clearance: `Completed interview: Strong Hire, Medium Hire or Low Hire → Cleared; Reject → Not Cleared. Any other status (no show, partially completed, etc.) is shown as the Interview App has it.`,
    levels: [
      ["L4", "HTML & CSS ≥ 4 AND JavaScript ≥ 4 AND React ≥ 4 AND Machine Coding ≥ 4"],
      ["L3", "React ≥ 3 AND Machine Coding ≥ 3"],
      ["L2", "JavaScript ≥ 3"],
      ["L1", "HTML & CSS ≥ 3"],
      ["Below L1", "none of the above"],
    ],
    levelsNote: "Checked top to bottom — the first rule that matches wins. Blank if any of the four ratings is missing.",
    scopeNote: "Interviews dated before 26 Sept 2026. From 26 Sept they're in Frontend Development 2.0.",
  },
  "FRONTEND2:": {
    scopeNote: "Frontend Development interviews dated 26 Sept 2026 or later (same Interview App template as v1).",
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.FRONTEND2,
    verdictNote: "Exception: Riya (391f75ec-28bf-49aa-81a8-df9576ad4474) uses Strong Hire ≥ 75, Medium Hire ≥ 60, Low Hire ≥ 45, Reject < 45.",
    blankOnMismatch: true,
    clearance: `Completed interview: Strong Hire, Medium Hire or Low Hire → Cleared; Reject → Not Cleared. Any other status (no show, partially completed, etc.) is shown as the Interview App has it.`,
    levels: [
      ["L4", "HTML & CSS ≥ 2.5 AND JavaScript ≥ 2.5 AND React ≥ 2.5 AND Machine Coding ≥ 2.5 AND Production Frontend ≥ 2.5"],
      ["L3", "HTML & CSS ≥ 2.5 AND JavaScript ≥ 2.5 AND React ≥ 2.5 AND Machine Coding ≥ 2.5"],
      ["L2", "HTML & CSS ≥ 2.5 AND JavaScript ≥ 2.5"],
      ["L1", "HTML & CSS ≥ 2.5"],
      ["Below L1", "none of the above"],
    ],
    levelsNote: "Checked top to bottom — the first rule that matches wins. Communication is not part of Levels. Blank if any of the five ratings is missing.",
  },
  "DSA:": {
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.DSA,
    blankOnMismatch: true,
    clearance: HIRE_BAND_CLEARANCE(VERDICT_CUTOFFS.DSA),
    levels: [
      ["L4", "Problem 1 Approach ≥ 4 AND Problem 1 Code ≥ 4 AND Problem 2 Approach ≥ 4 AND Problem 2 Code ≥ 4 AND DSA Theory ≥ 4"],
      ["L3", "Problem 2 Code ≥ 3 AND (75% × avg(Problem 2 Approach, Problem 2 Code) + 25% × DSA Theory) ≥ 3"],
      ["L2", "Problem 1 Code ≥ 3 AND (75% × avg(Problem 1 Approach, Problem 1 Code) + 25% × DSA Theory) ≥ 3"],
      ["Below L2", "none of the above"],
    ],
    levelsNote: "Checked top to bottom — the first rule that matches wins. Blank if any of the five ratings is missing.",
  },
  "SWE:": {
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.SWE,
    blankOnMismatch: true,
    clearance: `Completed interview: Strong Hire, Medium Hire or Low Hire → Cleared; Reject → Not Cleared. Any other status (no show, partially completed, etc.) is shown as the Interview App has it.`,
    levels: [
      ["L3", "Core CS Fundamentals, SQL Query Task, OOP Concepts, OOP Design Task, Software Design & Clean Code and Code Review Exercise all ≥ 2.5"],
      ["L2", "Core CS Fundamentals, SQL Query Task, OOP Concepts and OOP Design Task all ≥ 2.5"],
      ["L1", "Core CS Fundamentals and SQL Query Task both ≥ 2.5"],
      ["Below L1", "none of the above"],
    ],
    levelsNote: "Checked top to bottom — the first rule that matches wins. Blank if any of the six ratings is missing.",
  },
  "BACKEND:": {
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.BACKEND,
    blankOnMismatch: true,
    clearance: `Completed interview: Strong Hire, Medium Hire or Low Hire → Cleared; Reject → Not Cleared. Any other status (no show, partially completed, etc.) is shown as the Interview App has it.`,
    levels: [
      ["L4", "Backend Foundations, CRUD Endpoint Task, Database & Auth, Debug/Fix Task, Backend Advanced and Production Backend all ≥ 2.5"],
      ["L3", "Backend Foundations, CRUD Endpoint Task, Database & Auth, Debug/Fix Task and Backend Advanced all ≥ 2.5"],
      ["L2", "Backend Foundations, CRUD Endpoint Task, Database & Auth and Debug/Fix Task all ≥ 2.5"],
      ["L1", "Backend Foundations and CRUD Endpoint Task both ≥ 2.5"],
      ["Below L1", "none of the above"],
    ],
    levelsNote: "Checked top to bottom — the first rule that matches wins. Blank if any of the six ratings is missing.",
  },
  "IRPL1:": {
    finalScore: "Interview App's final rating, shown as-is (out of 5) — no old/new rubric weighting applied.",
    verdict: null,
    clearance: `Completed interview: Final Score ≥ 3.5 (70% of 5) → Cleared; below 3.5 → Not Cleared. Completed but no Final Score yet → "Completed".`,
    levels: null,
  },
  "IRPGENAI:": {
    finalScore: "Interview App's final rating (out of 5) × 20 → out of 100.",
    verdict: VERDICT_CUTOFFS.IRPGENAI,
    clearance: HIRE_BAND_CLEARANCE(VERDICT_CUTOFFS.IRPGENAI),
    levels: null,
  },
};

function InterviewCriteriaPanel({ criteria }) {
  const h = { fontSize: 11, fontWeight: 800, letterSpacing: 0.6, textTransform: "uppercase", color: C.accentDark, margin: "18px 0 8px" };
  const p = { fontSize: 13, color: C.text, lineHeight: 1.6, margin: 0 };
  const cell = { border: `1px solid ${C.border}`, padding: "6px 10px", fontSize: 12.5, verticalAlign: "top" };
  const { verdict, levels } = criteria;
  return (
    <div>
      {criteria.scopeNote && (<>
        <div style={{ ...h, marginTop: 0 }}>Which interviews</div>
        <p style={p}>{criteria.scopeNote}</p>
      </>)}
      <div style={{ ...h, ...(criteria.scopeNote ? {} : { marginTop: 0 }) }}>Final Score</div>
      <p style={p}>{criteria.finalScore}</p>

      {verdict && (<>
        <div style={h}>Verdict Band <span style={{ fontWeight: 600, textTransform: "none", letterSpacing: 0, color: C.muted }}>(on the 0–100 Final Score)</span></div>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <tbody>
            {verdict.bands.map(([label, min], i) => (
              <tr key={label}>
                <td style={{ ...cell, fontWeight: 700, width: 140 }}>{label}</td>
                <td style={cell}>{i === 0 ? `≥ ${min}` : `≥ ${min} and < ${verdict.bands[i - 1][1]}`}</td>
              </tr>
            ))}
            <tr>
              <td style={{ ...cell, fontWeight: 700 }}>{verdict.below}</td>
              <td style={cell}>{`< ${verdict.bands[verdict.bands.length - 1][1]}`}</td>
            </tr>
          </tbody>
        </table>
        {criteria.verdictNote && <p style={{ ...p, fontSize: 12, color: C.muted, marginTop: 6 }}>{criteria.verdictNote}</p>}
      </>)}

      <div style={h}>Status</div>
      <p style={p}>{criteria.clearance}</p>

      {levels && (<>
        <div style={h}>Levels <span style={{ fontWeight: 600, textTransform: "none", letterSpacing: 0, color: C.muted }}>(on the section ratings, out of 5)</span></div>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <tbody>
            {levels.map(([label, rule]) => (
              <tr key={label}>
                <td style={{ ...cell, fontWeight: 700, width: 90, whiteSpace: "nowrap" }}>{label}</td>
                <td style={cell}>{rule}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {criteria.levelsNote && <p style={{ ...p, fontSize: 12, color: C.muted, marginTop: 6 }}>{criteria.levelsNote}</p>}
      </>)}

      <div style={h}>Other statuses</div>
      <ul style={{ ...p, paddingLeft: 18 }}>
        <li>Interviews that aren't completed (scheduled, no_show, cancelled, …) show the Interview App's status as-is in the Status column.</li>
        <li>⚠️ Status/data mismatch: feedback was submitted but the interview isn't marked completed (partially completed interviews are exempt). The scores may belong to an earlier attempt{criteria.blankOnMismatch ? ", so Verdict Band and Levels are left blank for that row" : ""}.</li>
      </ul>
    </div>
  );
}

// Slots shown in the stakeholder/ops stats overview at the top of the Interviews page.
// "A:TR1" is deliberately excluded — its row builder above is a placeholder with no live
// rubric data or clearance logic yet ("Bucket A currently has no live data from the
// Interview Coordinator App"), so there's nothing real to summarize for it. "IRPL1:" now has
// routing, confirmed rubric mapping, and a Final Score/Clearance Status formula (see
// ACADEMY_ROW_BUILDERS), so it's included below like every other live bucket.
const INTERVIEW_STATS_SLOTS = [
  { slotKey: "B:TR1",    bucketId: "B",        subTab: "TR1", label: "Bucket B — TR1" },
  { slotKey: "B:TR2",    bucketId: "B",        subTab: "TR2", label: "Bucket B — TR2" },
  { slotKey: "C:",       bucketId: "C",        subTab: "",    label: "Bucket C" },
  { slotKey: "FRONTEND:", bucketId: "FRONTEND", subTab: "",   label: "Frontend Development" },
  { slotKey: "DSA:",     bucketId: "DSA",      subTab: "",    label: "Programming with Problem Solving (DSA)" },
  { slotKey: "SWE:",     bucketId: "SWE",      subTab: "",    label: "Software Engineering Fundamentals" },
  { slotKey: "BACKEND:", bucketId: "BACKEND",  subTab: "",    label: "Backend Development" },
  { slotKey: "IRPL1:",   bucketId: "IRPL1",    subTab: "",    label: "IRP L1" },
  { slotKey: "IRPGENAI:", bucketId: "IRPGENAI", subTab: "",   label: "IRP Gen AI" },
];

// Tallies a built row set by a key, dropping blanks — used for Verdict Band and Levels so a
// slot whose criteria haven't been defined yet (e.g. SWE/Backend Levels, see ACADEMY_ROW_BUILDERS
// above) naturally reports no counts instead of a row full of zeros, and the overview can just
// skip rendering that line for it.
function tallyNonBlank(rows, key) {
  const counts = {};
  for (const r of rows) {
    const v = r[key];
    if (v === undefined || v === null || v === "") continue;
    counts[v] = (counts[v] || 0) + 1;
  }
  return counts;
}

// Synced docs carry Firestore Timestamps, ISO strings or plain dates depending on the field.
function toMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "number") return v;
  const t = Date.parse(v);
  return isNaN(t) ? 0 : t;
}

// The Interview App's exact "partially completed" status string hasn't been seen on a synced doc
// yet, so any status mentioning "partial" counts — tighten this once the real value is known.
const isPartialStatus = (status) => /partial/i.test(status || "");

// Funnel per interview template, counted in unique students (candidateUid), not attempts: a
// student with retries counts once.
// - Attempted: has at least one completed or partially completed interview (no-show/cancelled
//   don't count). Clearance/Verdict/Levels use their latest Cleared/Not Cleared attempt.
// - Partially Completed: attempted, but only ever partially (no fully completed interview).
// - Scheduled / No-Show / Cancelled: never attempted, and their latest interview has that status
//   (Scheduled = booked but not happened yet: scheduled or pending_acceptance).
// - Pending: eligible minus attempted (so it includes no-shows, cancellations and not-yet-scheduled).
// When eligibility has been uploaded for the template (Results → Interview Eligibility), counts are
// restricted to eligible students and anyone interviewed without being on the list is counted
// separately as notOnList; with no upload, everyone interviewed is counted and eligible/pending
// are null.
// Reuses the same per-slot row builder the table itself renders with, so Cleared/Verdict/Levels
// can never drift from what someone sees when they click into the slot — no separate copy of any
// clearance/verdict/level rule lives here.
// UIDs are compared ignoring case, spaces and invisible characters (non-breaking/zero-width
// spaces, BOMs) — these sneak in when UIDs are copied through spreadsheets and made identical-
// looking UIDs fail to match. Student UIDs are UUIDs, so when one is present only that part is
// compared: the Interview App has been seen storing the name glued on after it
// ("625d73ef-… Pavan Kumar", 2026-10-15), which would otherwise never match.
function normUid(v) {
  const raw = String(v || "");
  const uuid = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return (uuid ? uuid[0] : raw).replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, "").toLowerCase();
}

function computeSlotStats(academyInterviews, slotKey, eligibility = []) {
  const byStudent = new Map();
  for (const iv of academyInterviews) {
    const ivSlot = academySlotOf(iv);
    if (!(STATS_SLOT_MEMBERS[slotKey] || [slotKey]).includes(ivSlot)) continue;
    // A doc synced without candidateUid can't be matched to any upload; keyed by its own doc id
    // so it still counts as one student, and flagged in the not-on-list popup.
    const uid = normUid(iv.candidateUid) || `doc:${iv.id}`;
    const at = toMillis(iv.feedbackSubmittedAt) || toMillis(iv.updatedAt) || toMillis(iv.scheduledDate);
    if (!byStudent.has(uid)) byStudent.set(uid, []);
    byStudent.get(uid).push({ iv, row: ACADEMY_ROW_BUILDERS[ivSlot](iv), at });
  }

  const eligibleIds = new Set(eligibility.filter(e => e.templateSlot === slotKey && e.eligible).map(e => normUid(e.studentId)));
  const hasEligibility = eligibleIds.size > 0;
  const funnel = [...byStudent.entries()].filter(([uid]) => !hasEligibility || eligibleIds.has(uid));

  const latest = (list) => list.reduce((best, a) => (a.at > best.at ? a : best));
  let attempted = 0, partial = 0, scheduled = 0, noShow = 0, cancelled = 0;
  const latestRows = [];
  for (const [, attempts] of funnel) {
    const full = attempts.filter(a => a.iv.status === "completed");
    const tried = attempts.filter(a => a.iv.status === "completed" || isPartialStatus(a.iv.status));
    if (tried.length === 0) {
      const last = latest(attempts).iv.status;
      if (last === "no_show") noShow++;
      else if (last === "cancelled") cancelled++;
      else if (last === "scheduled" || last === "pending_acceptance") scheduled++;
      continue;
    }
    attempted++;
    if (full.length === 0) partial++;
    const decided = tried.filter(a => a.row.status === "Cleared" || a.row.status === "Not Cleared");
    latestRows.push(latest(decided.length > 0 ? decided : tried).row);
  }

  return {
    eligible: hasEligibility ? eligibleIds.size : null,
    attempted,
    partial,
    noShow,
    cancelled,
    scheduled,
    pending: hasEligibility ? eligibleIds.size - attempted : null,
    notOnList: hasEligibility ? byStudent.size - funnel.length : 0,
    // Details for the "not on list" popup. possibleMatch = someone on this template's eligibility
    // list with the same email or name, which usually means the UID differs between the CSV and
    // the Interview App rather than the student genuinely not being eligible.
    notOnListStudents: !hasEligibility ? [] : [...byStudent.entries()]
      .filter(([uid]) => !eligibleIds.has(uid))
      .map(([, attempts]) => {
        const last = attempts.reduce((best, a) => (a.at > best.at ? a : best));
        const name = (last.iv.candidateName || "").trim();
        const email = (last.iv.candidateEmail || "").trim();
        const norm = (v) => (v || "").trim().toLowerCase().replace(/\s+/g, " ");
        const onList = eligibility.filter(e => e.templateSlot === slotKey && e.eligible);
        const byEmail = email && onList.find(e => norm(e.email) === norm(email));
        const byName = !byEmail && name && onList.find(e => norm(e.name) === norm(name));
        const possibleMatch = byEmail || byName;
        return {
          uid: last.iv.candidateUid || "", missingUid: !normUid(last.iv.candidateUid),
          name, email, matchedBy: byEmail ? "email" : byName ? "name" : "",
          date: last.iv.scheduledDate || "", status: last.row.status || last.iv.status || "",
          attempts: attempts.length,
          possibleMatch: possibleMatch ? { name: possibleMatch.name, uid: possibleMatch.studentId, email: possibleMatch.email } : null,
        };
      }),
    cleared: latestRows.filter(r => r.status === "Cleared").length,
    notCleared: latestRows.filter(r => r.status === "Not Cleared").length,
    // IRP Gen AI spells its lowest band "Rejected"; counted under VERDICT_BAND_ORDER's "Reject".
    verdictCounts: tallyNonBlank(latestRows.map(r => r.verdict === "Rejected" ? { ...r, verdict: "Reject" } : r), "verdict"),
    levelsCounts: tallyNonBlank(latestRows, "levels"),
  };
}

// Strong Hire -> Reject reads as a recommendation quality scale, not four unrelated categories,
// so it gets a traffic-light order (green -> amber/red) rather than arbitrary categorical hues —
// a reader shouldn't need the legend to guess which end is "good".
const VERDICT_BAND_ORDER = ["Strong Hire", "Medium Hire", "Low Hire", "Reject"];
const VERDICT_BAND_HEX = { "Strong Hire": C.green, "Medium Hire": C.blue, "Low Hire": C.yellow, "Reject": C.red };

// Levels (skill tier) is ordinal but not good/bad the way Verdict Band is — "Below L1" isn't a
// failure the way "Reject" is, just an earlier rung — so it gets one sequential hue stepped
// light -> dark by rank instead of borrowing the traffic-light colors. accentLight -> accentDark.
const LEVELS_RAMP = ["#f5ebe3", "#eccbb0", "#e0a878", "#d1792f", "#b8531a", "#8a3a0c"];
function rampColor(ramp, index, count) {
  if (count <= 1) return ramp[ramp.length - 1];
  return ramp[Math.round((index / (count - 1)) * (ramp.length - 1))];
}

// A compact 100%-stacked bar + a co-located legend line (colored dot + label + exact count) —
// the dot carries identity, the text stays in ink color rather than the segment's hue (a light
// segment color, e.g. the yellow Verdict Band step, would be unreadable as text). Hovering a
// segment shows its exact share via the native title tooltip. Segments already carry >0 values.
function StackedBar({ segments, width = 120 }) {
  const total = segments.reduce((s, seg) => s + seg.value, 0);
  if (total === 0) return <span style={{ color: C.muted, fontSize: 11 }}>—</span>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <div style={{ display: "flex", width, height: 14, borderRadius: 7, overflow: "hidden" }}>
        {segments.map((seg, i) => (
          <div
            key={seg.label}
            title={`${seg.label}: ${seg.value} (${Math.round((seg.value / total) * 100)}%)`}
            style={{
              width: `${(seg.value / total) * 100}%`,
              background: seg.color,
              boxShadow: i < segments.length - 1 ? `inset -2px 0 0 0 ${C.surface}` : "none",
            }}
          />
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", maxWidth: width }}>
        {segments.map(seg => (
          <span key={seg.label} style={{ fontSize: 10.5, color: C.muted, display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: seg.color, display: "inline-block", flexShrink: 0 }} />
            {seg.label} <strong style={{ color: C.text }}>{seg.value}</strong>
          </span>
        ))}
      </div>
    </div>
  );
}

// A funnel count plus its conversion from the stage it's measured against (e.g. 38 · 76% of
// eligible). Whole-number percents only, so nothing here ever shows more than 2 decimals.
function FunnelCount({ value, of, ofLabel }) {
  return (
    <div>
      <strong style={{ fontSize: 13, color: C.text }}>{value}</strong>
      {of > 0 && <div style={{ fontSize: 10.5, color: C.muted, marginTop: 2 }}>{Math.round((value / of) * 100)}% of {ofLabel}</div>}
    </div>
  );
}

// Lives on its own "Overview" tab (see INTERVIEW_BUCKETS) rather than a panel stacked above the
// per-bucket table, so it costs zero space once someone has actually picked a bucket to look at,
// and reuses the tab bar's own navigation instead of teaching a second (expand/collapse) one.
// One row per slot rather than one card per slot scales to however many interview types get
// added later (just more table rows), and Clearance / Verdict Band / Levels each get their own
// column instead of badges piled together with no way to tell which stat is which.
// Each template row can expand into one sub-row per cohort its eligible students are tagged with
// (plus "No cohort" for untagged ones). A sub-row is the same funnel computed against only that
// cohort's slice of the eligibility list, so the sub-rows' Eligible counts add up to the template's.
function InterviewStatsOverview({ academyInterviews, eligibility, cohorts, onSelectSlot }) {
  const [notOnListView, setNotOnListView] = useState(null); // { label, students } | null
  const [expandedSlots, setExpandedSlots] = useState(new Set());
  const toggleSlot = (slotKey) => setExpandedSlots(prev => {
    const next = new Set(prev);
    if (next.has(slotKey)) next.delete(slotKey); else next.add(slotKey);
    return next;
  });
  const cohortGroups = (slotKey) => {
    const onList = (eligibility || []).filter(e => e.templateSlot === slotKey && e.eligible);
    if (!onList.some(e => e.cohortId)) return [];
    const ids = [...new Set(onList.map(e => e.cohortId || null))];
    return ids
      .map(id => ({ id, label: cohortLabel(cohorts, id), list: onList.filter(e => (e.cohortId || null) === id) }))
      .sort((a, b) => (a.id ? 0 : 1) - (b.id ? 0 : 1) || a.label.localeCompare(b.label));
  };
  // Header cells stick to the top of the table's own scroll area, so the column names stay in view
  // while scrolling down through the templates. The bottom line is an inset shadow because a real
  // border on a sticky cell scrolls away under border-collapse.
  const thStyle = { fontSize: 10, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: C.muted, textAlign: "left", padding: "8px 10px", position: "sticky", top: 0, zIndex: 1, background: C.surfaceAlt, boxShadow: `inset 0 -1px 0 ${C.border}` };
  const tdStyle = { padding: "10px 10px", verticalAlign: "top", borderBottom: `1px solid ${C.border}` };

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>Interview funnel, by template</div>
        <div style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>Eligible → Scheduled → Attempted → Cleared, in unique students. Use <strong>Open table</strong> to see a template's interviews, and <strong>Split by cohort</strong> to break a template down by cohort.</div>
      </div>

      <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
        <div style={{ overflow: "auto", maxHeight: "calc(100vh - 260px)", minHeight: 240 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                <th style={thStyle}>Interview Template</th>
                <th style={thStyle}>Eligible</th>
                <th style={thStyle}>Attempted</th>
                <th style={thStyle}>Clearance</th>
                <th style={thStyle}>Verdict Band</th>
                <th style={thStyle}>Levels</th>
                <th style={thStyle}>Scheduled</th>
                <th style={thStyle}>Cancelled</th>
                <th style={thStyle}>No-Show</th>
                <th style={thStyle}>Partially Completed</th>
                <th style={thStyle}>Pending</th>
              </tr>
            </thead>
            <tbody>
              {INTERVIEW_STATS_SLOTS.flatMap(slot => {
                const groups = cohortGroups(slot.slotKey);
                const expanded = groups.length > 0 && expandedSlots.has(slot.slotKey);
                const renderRow = (stats, { key, sub, label }) => {
                const plain = (n) => <strong style={{ fontSize: 13, color: C.text }}>{n}</strong>;
                const verdictSegments = VERDICT_BAND_ORDER
                  .filter(b => stats.verdictCounts[b])
                  .map(b => ({ label: b, value: stats.verdictCounts[b], color: VERDICT_BAND_HEX[b] }));
                const levelKeys = Object.keys(stats.levelsCounts).sort();
                const levelSegments = levelKeys.map((l, i) => ({ label: l, value: stats.levelsCounts[l], color: rampColor(LEVELS_RAMP, i, levelKeys.length) }));
                // Rows don't navigate on click any more (a stray click on the name used to jump into
                // the table) — "Open table" and "Split by cohort" are explicit buttons instead. An
                // expanded template and its cohort rows share an accent rail down the left edge and a
                // tinted background, so the group reads as one block.
                const inGroup = sub || expanded;
                const rowBg = sub ? C.accentLight : "transparent";
                const firstCell = {
                  ...tdStyle, color: C.text, width: 170, minWidth: 150,
                  boxShadow: inGroup ? `inset 4px 0 0 ${C.accent}` : "none",
                  paddingLeft: sub ? 26 : 12,
                };
                return (
                  <tr key={key} style={{ background: rowBg }}>
                    <td style={firstCell}>
                      {sub ? (<>
                        <div style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.6, textTransform: "uppercase", color: C.accent }}>Cohort</div>
                        <div style={{ fontWeight: 700, fontSize: 12.5 }}>{label}</div>
                      </>) : (<>
                        <div style={{ fontWeight: 700, fontSize: 13 }}>{label}</div>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 6, marginTop: 6 }}>
                          <button
                            onClick={() => onSelectSlot(slot.bucketId, slot.subTab)}
                            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: C.accent, fontSize: 11.5, fontWeight: 700, fontFamily: "inherit" }}
                          >Open table →</button>
                          {groups.length > 0 && (
                            <button
                              onClick={() => toggleSlot(slot.slotKey)}
                              style={{ background: expanded ? C.accent : C.surface, color: expanded ? "#fff" : C.accentDark, border: `1px solid ${C.accent}`, borderRadius: 999, padding: "3px 10px", cursor: "pointer", fontSize: 11.5, fontWeight: 700, fontFamily: "inherit", whiteSpace: "nowrap" }}
                            >{expanded ? "▾ Hide cohorts" : `▸ Split by cohort (${groups.length})`}</button>
                          )}
                        </div>
                      </>)}
                    </td>
                    <td style={tdStyle}>
                      {stats.eligible === null
                        ? <span style={{ color: C.muted }} title="No eligibility uploaded for this template yet (Results → Interview Eligibility)">—</span>
                        : <strong style={{ fontSize: 13, color: C.text }}>{stats.eligible}</strong>}
                      {!sub && stats.notOnList > 0 && (
                        <div
                          onClick={e => { e.stopPropagation(); setNotOnListView({ label: slot.label, students: stats.notOnListStudents }); }}
                          style={{ fontSize: 10.5, color: C.red, marginTop: 2, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}
                          title="Interviewed for this template but not on its eligibility list — not counted in this funnel. Click to see who."
                        >
                          ⚠️ +{stats.notOnList} not on list
                        </div>
                      )}
                    </td>
                    <td style={tdStyle}><FunnelCount value={stats.attempted} of={stats.eligible} ofLabel="eligible" /></td>
                    <td style={tdStyle}>
                      <StackedBar segments={[
                        { label: "Cleared", value: stats.cleared, color: C.green },
                        { label: "Not Cleared", value: stats.notCleared, color: C.red },
                      ]} />
                    </td>
                    <td style={tdStyle}>{verdictSegments.length === 0 ? <span style={{ color: C.muted }}>—</span> : <StackedBar segments={verdictSegments} />}</td>
                    <td style={tdStyle}>{levelSegments.length === 0 ? <span style={{ color: C.muted }}>—</span> : <StackedBar segments={levelSegments} />}</td>
                    <td style={tdStyle}>{plain(stats.scheduled)}</td>
                    <td style={tdStyle}>{plain(stats.cancelled)}</td>
                    <td style={tdStyle}>{plain(stats.noShow)}</td>
                    <td style={tdStyle}>{plain(stats.partial)}</td>
                    <td style={tdStyle}>
                      {stats.pending === null
                        ? <span style={{ color: C.muted }} title="Needs an eligibility upload for this template">—</span>
                        : <FunnelCount value={stats.pending} of={stats.eligible} ofLabel="eligible" />}
                    </td>
                  </tr>
                );
                };
                const rows = [renderRow(computeSlotStats(academyInterviews, slot.slotKey, eligibility || []), { key: slot.slotKey, sub: false, label: slot.label })];
                if (expanded) {
                  for (const g of groups) {
                    rows.push(renderRow(computeSlotStats(academyInterviews, slot.slotKey, g.list), { key: `${slot.slotKey}|${g.id || "none"}`, sub: true, label: g.label }));
                  }
                }
                return rows;
              })}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: 10.5, color: C.muted, padding: "8px 14px", background: C.surfaceAlt, borderTop: `1px solid ${C.border}` }}>
          All counts are unique students (matched by Student UID). Eligible comes from Results → Interview Eligibility — once a template has an upload, only students on its list are counted. Attempted = completed or partially completed at least one interview (no-show/cancelled don't count); Clearance, Verdict Band and Levels use each student's latest decided attempt. Scheduled / Cancelled / No-Show = never attempted, latest interview has that status (Scheduled = booked, not happened yet). Partially Completed = attempted, but never fully completed. Pending = Eligible − Attempted. ▸ splits a template by cohort (set in Results → Interview Eligibility).
        </div>
      </div>
      {notOnListView && (
        <Modal title={`Not on eligibility list — ${notOnListView.label}`} onClose={() => setNotOnListView(null)} width={760}>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 12, lineHeight: 1.6 }}>
            These students were interviewed for this template, but their Student UID isn't on its eligibility list (Results → Interview Eligibility), so they're left out of the funnel.
            Fix it by uploading them, or — if a <strong>possible match</strong> is shown — by correcting the UID in your CSV to the one the Interview App has.
          </div>
          <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, overflow: "auto", maxHeight: 420 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: C.surfaceAlt }}>
                  <th style={thStyle}>Student (Interview App)</th>
                  <th style={thStyle}>Latest Interview</th>
                  <th style={thStyle}>Possible Match on List</th>
                </tr>
              </thead>
              <tbody>
                {notOnListView.students.map((st, i) => (
                  <tr key={st.uid || i}>
                    <td style={tdStyle}>
                      <div style={{ fontWeight: 700, color: C.text }}>{st.name || "—"}</div>
                      {st.missingUid
                        ? <div style={{ fontSize: 11, color: C.red, fontWeight: 700 }}>No UID from the Interview App — can't be matched</div>
                        : <div style={{ fontSize: 11, color: C.muted, wordBreak: "break-all" }}>UID: {st.uid}</div>}
                      {st.email && <div style={{ fontSize: 11, color: C.muted }}>{st.email}</div>}
                    </td>
                    <td style={tdStyle}>
                      <div>{st.date ? fmtDate(st.date) : "—"}</div>
                      <div style={{ fontSize: 11, color: C.muted }}>{st.status || "—"}{st.attempts > 1 ? ` · ${st.attempts} attempts` : ""}</div>
                    </td>
                    <td style={tdStyle}>
                      {st.possibleMatch ? (
                        <>
                          <div style={{ fontWeight: 700, color: C.text }}>{st.possibleMatch.name || "—"}</div>
                          <div style={{ fontSize: 11, color: C.red, wordBreak: "break-all" }}>UID on list: {st.possibleMatch.uid}</div>
                          <div style={{ fontSize: 11, color: C.muted }}>matched by {st.matchedBy}</div>
                        </>
                      ) : <span style={{ color: C.muted }}>No one with this email or name</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
    </div>
  );
}

function InterviewsPage({ role, eligibility, cohorts }) {
  // Overview is the landing tab — it's also a fix, not just a preference: "A" (the old default)
  // lands on Bucket A / NxtMock, which has no live data wired up at all (see ACADEMY_ROW_BUILDERS),
  // so every fresh visit used to open on an empty table.
  const [bucketTab, setBucketTab] = useState("OVERVIEW");
  const [subTab, setSubTab] = useState("");
  const activeBucket = INTERVIEW_BUCKETS.find(b => b.id === bucketTab);
  const activeTable = INTERVIEW_TABLE_COLUMNS[`${bucketTab}:${subTab}`];

  const [academyInterviews, setAcademyInterviews] = useState([]);
  const [listenerError, setListenerError] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);
  const [confirmDeleteInterview, setConfirmDeleteInterview] = useState(null); // { _docId, _rawDoc, candidateName } | null
  const [deletedInterview, setDeletedInterview] = useState(null); // { docId, data, candidateName } | null
  const canDeleteInterview = can(role, "interviews.delete");

  useEffect(() => {
    const unsub = onSnapshot(
      query(collection(db, "interviews"), orderBy("updatedAt", "desc")),
      (snap) => {
        const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        setAcademyInterviews(docs); setListenerError(null);
      },
      (err) => { console.error("interviews listener error:", err); setListenerError(err.message || "Failed to load interviews"); }
    );
    return unsub;
  }, []);

  const syncNow = async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      const idToken = await auth.currentUser.getIdToken();
      const res = await fetch("/api/ic-interviews", {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const data = await res.json();
      // 429 = server-enforced cooldown (see SYNC_COOLDOWN_MS in api/ic-interviews.js), added
      // to cap how often the full Academy-scoped collection gets re-read on the Interview
      // Coordinator App's side. data.error already carries a user-facing "try again in Ns" message.
      if (!res.ok || !data.ok) throw new Error(data.error || "Sync failed");
    } catch (err) {
      setSyncError(err.message || "Sync failed");
    } finally {
      setSyncing(false);
    }
  };

  // Hard delete (per explicit decision, 2026-10-12) — a row removed because it was genuinely
  // deleted on the Interview Coordinator App's side has nothing to recover, and a row removed
  // because it was a stray duplicate shouldn't linger "just in case". firestore.rules gates the
  // interviews collection on isSignedIn() only (same as every other internal collection — see the
  // comment there); canDeleteInterview (interviews.sync-style, Admin/Super Admin only) is what
  // actually restricts this client-side, matching house convention.
  const onDeleteInterview = async (docId) => {
    await deleteDoc(doc(db, "interviews", docId));
  };

  // Same Undo pattern as onUndoDelete for exams — re-creates the doc at its original id with its
  // original data (captured in _rawDoc before the delete). Doesn't survive a sync running in
  // between (if the interview still exists upstream, the next sync writes its own copy anyway; if
  // it was genuinely deleted upstream, Undo here just brings back our local copy, same as it would
  // for any other hard-deleted row).
  const onUndoDeleteInterview = async (docId, data) => {
    await setDoc(doc(db, "interviews", docId), data);
  };

  const selectBucket = (id) => {
    setBucketTab(id);
    setSubTab(INTERVIEW_BUCKETS.find(b => b.id === id).subheaders[0] || "");
  };
  // Unlike selectBucket (used by the tab bar, always lands on the bucket's first subheader),
  // the stats overview cards need to jump straight to one specific sub-slot, e.g. Bucket B's
  // TR2 card shouldn't land on TR1.
  const jumpToSlot = (bucketId, slotSubTab) => {
    setBucketTab(bucketId);
    setSubTab(slotSubTab);
  };

  // Derived from each doc's own `syncedAt` (written by api/ic-interviews.js on every pull sync)
  // rather than local component state, so "Last synced" survives page reloads and reflects
  // syncs triggered from any client, not just the one that clicked "Sync Now" this session.
  const lastSyncedAt = academyInterviews.reduce(
    (max, iv) => (iv.syncedAt && (!max || iv.syncedAt > max) ? iv.syncedAt : max),
    null
  );

  const slotKey = `${bucketTab}:${subTab}`;
  const academyRowBuilder = ACADEMY_ROW_BUILDERS[slotKey];
  // Cohort comes from the student's eligibility record for this template (matched by UID, same as
  // the Overview funnel). Only shown once the template has an eligibility list at all — before
  // that every row would just read "Not on eligibility list".
  const slotEligibility = (eligibility || []).filter(e => e.templateSlot === eligibilitySlotOf(slotKey) && e.eligible !== false);
  const eligByUid = new Map(slotEligibility.map(e => [normUid(e.studentId), e]));
  const showCohort = !!academyRowBuilder && slotEligibility.length > 0;
  const activeRows = academyRowBuilder
    ? academyInterviews.filter(iv => academySlotOf(iv) === slotKey).map(iv => {
        const row = academyRowBuilder(iv);
        if (!showCohort) return row;
        const e = eligByUid.get(normUid(iv.candidateUid));
        return { ...row, cohort: e ? cohortLabel(cohorts, e.cohortId) : "Not on eligibility list" };
      })
    : (activeTable?.rows || []);
  const tableColumns = activeTable && showCohort
    ? (() => {
        const at = activeTable.columns.findIndex(c => c.key === "candidateName") + 1;
        return [...activeTable.columns.slice(0, at), { key: "cohort", label: "Cohort" }, ...activeTable.columns.slice(at)];
      })()
    : activeTable?.columns;
  const syncBannerError = listenerError || syncError;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 24 }}>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Interviews</h1>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 11, color: C.muted }}>
            Pulls all Academy interviews from the Interview Coordinator App{lastSyncedAt ? ` · Last synced ${new Date(lastSyncedAt).toLocaleString()}` : ""}
          </span>
          {can(role, "interviews.sync") && <Btn variant="secondary" onClick={syncNow} disabled={syncing}>{syncing ? "Syncing…" : "Sync Now"}</Btn>}
        </div>
      </div>

      {syncBannerError && (
        <div style={{ marginBottom: 16, fontSize: 12, color: C.red, background: C.redLight, border: "1px solid #fca5a5", borderRadius: 7, padding: "10px 14px" }}>{syncBannerError}</div>
      )}

      {/* Tabs share the row and shrink from 140px rather than holding a fixed width — with ten
          buckets a fixed width overflowed the page and made the whole page scroll sideways. The bar
          itself scrolls only if the window is too narrow even for the shrunk tabs; its bottom line is
          an inset shadow, since a scrolling container would clip the old -2px-overlap underline. */}
      <div style={{ display: "flex", gap: 2, marginBottom: activeBucket.subheaders.length ? 12 : 24, boxShadow: `inset 0 -2px 0 ${C.border}`, overflowX: "auto" }}>
        {INTERVIEW_BUCKETS.map(b => (
          <button key={b.id} onClick={() => selectBucket(b.id)} style={{ background: "none", border: "none", borderBottom: `2px solid ${bucketTab === b.id ? C.accent : "transparent"}`, padding: "8px 6px", flex: "0 1 140px", minWidth: 104, whiteSpace: "normal", wordBreak: "keep-all", overflowWrap: "normal", textAlign: "center", lineHeight: 1.3, fontSize: 13, fontWeight: 700, cursor: "pointer", color: bucketTab === b.id ? C.accent : C.muted, fontFamily: "inherit", transition: "all 0.15s" }}>{b.label}</button>
        ))}
      </div>

      {bucketTab === "OVERVIEW" ? (
        <InterviewStatsOverview academyInterviews={academyInterviews} eligibility={eligibility} cohorts={cohorts} onSelectSlot={jumpToSlot} />
      ) : (
        <>
          {activeBucket.subheaders.length > 0 && (
            <div style={{ display: "flex", gap: 8, marginBottom: 24 }}>
              {activeBucket.subheaders.map(s => (
                <button key={s} onClick={() => setSubTab(s)} style={{ background: subTab === s ? C.accentLight : C.surface, border: `1px solid ${subTab === s ? C.accent : C.border}`, borderRadius: 7, padding: "5px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", color: subTab === s ? C.accent : C.muted, fontFamily: "inherit" }}>{s}</button>
              ))}
            </div>
          )}

          {activeTable ? (
            <InterviewDataTable
              key={`${bucketTab}:${subTab}`}
              columns={tableColumns}
              rows={activeRows}
              source={activeTable.source}
              exportLabel={`${activeBucket.label}${subTab ? ` - ${subTab}` : ""}`.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "")}
              canDelete={canDeleteInterview}
              onRequestDelete={setConfirmDeleteInterview}
              criteria={INTERVIEW_CRITERIA[`${bucketTab}:${subTab}`]}
              criteriaTitle={`${activeBucket.label}${subTab ? ` – ${subTab}` : ""}`}
            />
          ) : (
            <EmptyState icon="🎤" title={`${activeBucket.label}${subTab ? ` – ${subTab}` : ""}`} sub="No data yet." />
          )}
        </>
      )}

      {confirmDeleteInterview && (
        <Modal title="Delete Interview" onClose={() => setConfirmDeleteInterview(null)} width={420}>
          <div style={{ fontSize: 13, color: C.text, marginBottom: 20, lineHeight: 1.6 }}>
            Delete the interview for <strong>{confirmDeleteInterview.candidateName || "this candidate"}</strong>? You can undo this right after, but if it still exists on the Interview Coordinator App's side, the next sync will pull it back in regardless.
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setConfirmDeleteInterview(null)}>Cancel</Btn>
            <Btn variant="danger" onClick={async () => {
              const toDelete = confirmDeleteInterview;
              await onDeleteInterview(toDelete._docId);
              setConfirmDeleteInterview(null);
              setDeletedInterview({ docId: toDelete._docId, data: toDelete._rawDoc, candidateName: toDelete.candidateName });
            }}>Delete</Btn>
          </div>
        </Modal>
      )}

      {deletedInterview && (
        <Modal title="" onClose={() => setDeletedInterview(null)} width={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div style={{ width: 48, height: 48, borderRadius: "50%", background: "#fef2f2", border: "1.5px solid #fca5a5", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" stroke="#ef4444" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </div>
              <div>
                <div style={{ fontWeight: 900, fontSize: 18, color: C.text }}>Interview Deleted</div>
                <div style={{ fontSize: 13, color: C.muted, marginTop: 2 }}>{deletedInterview.candidateName || "Candidate"}</div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                onClick={async () => { await onUndoDeleteInterview(deletedInterview.docId, deletedInterview.data); setDeletedInterview(null); }}
                style={{ flex: 1, background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 700, cursor: "pointer", color: C.text, fontFamily: "inherit" }}
              >Undo Delete</button>
              <button
                onClick={() => setDeletedInterview(null)}
                style={{ flex: 1, background: C.accent, border: "none", borderRadius: 8, padding: "11px 0", fontSize: 13, fontWeight: 700, cursor: "pointer", color: "#fff", fontFamily: "inherit" }}
              >Done</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Page: Assessment Generation ──────────────────────────────────────────────

function StepBadge({ n }) {
  return <div style={{ width: 24, height: 24, background: C.accent, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 12, fontWeight: 800, flexShrink: 0 }}>{n}</div>;
}

function LinkRow({ label, url, isLast, copiedUrl, onCopy }) {
  const copied = copiedUrl === url;
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "6px 0", borderBottom: isLast ? "none" : `1px solid ${C.border}` }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase" }}>{label}</div>
        <div style={{ fontSize: 12, color: C.text, fontWeight: 600, wordBreak: "break-all", marginTop: 2 }}>{url}</div>
      </div>
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
        <button onClick={() => onCopy(url)} title="Copy" style={{ background: "none", border: "none", cursor: "pointer", color: copied ? C.green : C.muted, padding: 4, display: "inline-flex" }}>
          {copied
            ? <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3 8l3 3 7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            : <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4"/><path d="M3 11V3h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>}
        </button>
        <LinkChip url={url} label="Open" />
      </div>
    </div>
  );
}

function normConfigPairs(data) {
  if (Array.isArray(data)) return data.length ? data : [{ assessmentLink: "", configLink: "" }];
  if (data?.assessmentLink !== undefined) return [{ assessmentLink: data.assessmentLink || "", configLink: data.configLink || "" }];
  return [{ assessmentLink: "", configLink: "" }];
}

// Chrome/Edge extension ID is pinned via the "key" in topin-extension/manifest.json, so it's
// the same for everyone who loads that folder — see topin-extension/README.md for install steps.
const EXTENSION_ID = import.meta.env.VITE_TOPIN_EXTENSION_ID || "fiaepjjahhmphdlmkganmmamnookjkge";

// "9:00 AM" -> "09:00"
function to24h(t) {
  const m = String(t || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return "";
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

// The invite API wants the published assessment's org_id, which lives in its assessment link.
function orgIdFromLink(link) {
  return (String(link || "").match(/org_id=([0-9a-f-]{36})/i) || [])[1] || "";
}

// Clone's source needs the sample's *view* link, not its edit link.
function toViewLink(url) {
  return String(url || "").replace("/edit-assessment/", "/view-assessment/");
}

function sendToExtension(type, payload) {
  return new Promise((resolve, reject) => {
    if (!window.chrome?.runtime?.sendMessage) { reject(new Error("not_supported")); return; }
    try {
      window.chrome.runtime.sendMessage(EXTENSION_ID, { type, payload }, (response) => {
        if (window.chrome.runtime.lastError) { reject(new Error(window.chrome.runtime.lastError.message || "extension_unreachable")); return; }
        resolve(response);
      });
    } catch (e) { reject(e); }
  });
}

function AssessmentGenPage({ exams, configEntries, uploads, assessments, onAddAssessment, onUpdateAssessment, onSaveConfigEntry, onUpdateConfigEntry }) {
  const [selectedExamId, setSelectedExamId] = useState("");
  const [kind, setKind] = useState("Mock");
  const [cloneKey, setCloneKey] = useState("");
  const [cloneStatus, setCloneStatus] = useState("idle"); // idle | cloning | cloned
  const [reviewLink, setReviewLink] = useState("");
  const [reviewTabId, setReviewTabId] = useState(null);
  const [publishStatus, setPublishStatus] = useState("idle"); // idle | publishing | published
  const [published, setPublished] = useState(null);
  const [inviteStatus, setInviteStatus] = useState("idle"); // idle | inviting | invited
  const [inviteError, setInviteError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(null);
  const [currentAssessmentId, setCurrentAssessmentId] = useState(null);
  const [manualLink, setManualLink] = useState("");
  const [runError, setRunError] = useState("");

  // Topin automation extension — see /topin-extension. Runs in the person's own browser
  // under their own Topin login; nothing to install on a server or keep running.
  const [extState, setExtState] = useState("checking"); // checking | not_installed | ready
  const checkExtension = async () => {
    setExtState("checking");
    try { await sendToExtension("PING"); setExtState("ready"); }
    catch { setExtState("not_installed"); }
  };
  useEffect(() => { checkExtension(); }, []);

  const exam = exams.find(e => e.id === selectedExamId);
  const kindKey = kind === "Mock" ? "mock" : "main";

  const { mockTag, mainTag } = exam ? genTags(exam, exams) : { mockTag: "—", mainTag: "—" };
  const tag = exam ? (kind === "Mock" ? (exam.mockTagOverride || mockTag) : (exam.mainTagOverride || mainTag)) : "—";
  const slot = exam ? (kind === "Mock" ? exam.mockSlot : exam.mainSlot) : "—";
  const slotDisplay = exam
    ? fmtDateTimeRange(kind === "Mock" ? exam.mockStartDate : exam.mainStartDate, kind === "Mock" ? exam.mockEndDate : exam.mainEndDate, slot)
    : "—";

  const examStudents = (uploads || []).filter(u => u.examId === selectedExamId).flatMap(u => u.rows.filter(r => r._status !== "duplicate"));

  // Step 2: every exam of the same type with a config link on file for this Mock/Main kind — either
  // from a previous published assessment, or one the Content Team has already dropped in the Config Library.
  const cloneCandidates = exam ? exams
    .filter(e => e.type === exam.type)
    .flatMap(e => {
      const entry = (configEntries || []).find(ce => ce.examId === e.id);
      if (!entry) return [];
      return normConfigPairs(entry[kindKey])
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => p.configLink)
        .map(({ p, idx }) => ({
          key: `${e.id}::${idx}`,
          examId: e.id,
          pairIndex: idx,
          title: kind === "Mock" ? (e.mockTitle || e.type) : (e.mainTitle || e.type),
          date: kind === "Mock" ? e.mockStartDate : e.mainStartDate,
          configLink: p.configLink,
          assessmentLink: p.assessmentLink,
        }));
    })
    .sort((a, b) => (b.date || "").localeCompare(a.date || "")) : [];

  const cloneSource = cloneCandidates.find(c => c.key === cloneKey) || null;

  // Read-only preview of what Publish would do to the Config Library, once the real save is wired up.
  const configEntry = (configEntries || []).find(ce => ce.examId === selectedExamId);
  const willReplace = !!(cloneSource && cloneSource.examId === selectedExamId && !cloneSource.assessmentLink && configEntry);

  // Label for "✓ Cloned from …" — from the live selection, or from the saved record when resuming a pending invite.
  const clonedFromLabel = cloneSource
    ? { title: cloneSource.title, date: cloneSource.date }
    : (published?.sourceTitle ? { title: published.sourceTitle, date: published.sourceDate } : null);

  // Published assessments that still need students invited — surfaced so a POC can come back and finish later.
  const pendingInvites = (assessments || []).filter(a => !a.invited && a.id !== currentAssessmentId);

  const resetDownstream = () => {
    setCloneKey(""); setCloneStatus("idle"); setReviewLink(""); setReviewTabId(null);
    setPublishStatus("idle"); setPublished(null); setInviteStatus("idle"); setInviteError("");
    setCurrentAssessmentId(null); setRunError(""); setManualLink("");
  };

  const onSelectExam = (v) => { setSelectedExamId(v); resetDownstream(); };
  const onSelectKind = (k) => { setKind(k); resetDownstream(); };
  const copyUrl = (url) => { if (!url) return; navigator.clipboard?.writeText(url); setCopiedUrl(url); setTimeout(() => setCopiedUrl(null), 1500); };

  // Everything the automation needs comes from the exam record; report what's missing instead of guessing.
  const startDate = kind === "Mock" ? exam?.mockStartDate : exam?.mainStartDate;
  const endDate = (kind === "Mock" ? exam?.mockEndDate : exam?.mainEndDate) || startDate;
  const [slotStart, slotEnd] = (slot || "").split(" – ").map(to24h);
  const runTitle = exam ? ((kind === "Mock" ? exam.mockTitle : exam.mainTitle) || exam.type) : "";
  const missingForRun = [
    !startDate && "start date",
    !(slotStart && slotEnd) && "time slot",
    (!tag || tag === "—") && "exam tag",
  ].filter(Boolean);

  // Step 2: clone the chosen config, fill in title/tag/schedule, save it in Topin — nothing published
  // yet, nothing written to Academy Nexus yet. Leaves a tab open on the saved, reviewable config.
  const doClone = async () => {
    if (!cloneSource || missingForRun.length || extState !== "ready") return;
    setRunError(""); setCloneStatus("cloning");
    try {
      const res = await sendToExtension("CLONE", {
        sampleConfigLink: toViewLink(cloneSource.configLink),
        title: runTitle, tag, startDate, startTime: slotStart, endDate, endTime: slotEnd,
      });
      if (!res?.ok) throw new Error(res?.error || "The extension could not clone this config.");
      setReviewLink(res.editLink);
      setReviewTabId(res.tabId);
      setCloneStatus("cloned");
    } catch (e) {
      setCloneStatus("idle");
      setRunError(e.message === "not_supported" || e.message === "extension_unreachable"
        ? "Lost contact with the Topin automation extension — is it still installed and enabled?"
        : e.message);
      checkExtension();
    }
  };

  // Falls back to reopening reviewLink fresh if the tab we left open for review was closed —
  // the data's already saved in Topin, so that still works, it just lands on "Publish & Invite"
  // instead of "Final Review" (Topin's own behavior for a freshly opened, already-saved config).
  const openReviewTab = async () => {
    try {
      const res = await sendToExtension("FOCUS_TAB", { tabId: reviewTabId, fallbackUrl: reviewLink });
      if (res?.ok) { if (res.tabId != null) setReviewTabId(res.tabId); }
      else setRunError(res?.error || "Could not open the review tab.");
    } catch { setRunError("Lost contact with the Topin automation extension."); }
  };

  // Writes the freshly published pair back to the Config Library, replacing the awaiting-publish template when that was the source.
  const saveToConfigLibrary = async (newConfigLink, assessmentLink) => {
    const newPair = { configLink: newConfigLink, assessmentLink };
    const pairs = configEntry ? normConfigPairs(configEntry[kindKey]) : [];
    let next;
    if (willReplace) next = pairs.map((p, i) => (i === cloneSource.pairIndex ? newPair : p));
    else {
      const emptyIdx = pairs.findIndex(p => !p.configLink && !p.assessmentLink);
      next = emptyIdx >= 0 ? pairs.map((p, i) => (i === emptyIdx ? newPair : p)) : [...pairs, newPair];
    }
    if (configEntry) await onUpdateConfigEntry(configEntry.id, { [kindKey]: next });
    else await onSaveConfigEntry({ examId: selectedExamId, mock: [{ assessmentLink: "", configLink: "" }], main: [{ assessmentLink: "", configLink: "" }], [kindKey]: next });
  };

  const recordPublished = async (assessmentLink) => {
    const record = {
      examId: selectedExamId,
      examType: exam.type,
      kind,
      tag,
      assessmentLink,
      configLink: reviewLink,
      sourceTitle: cloneSource?.title || "",
      sourceDate: cloneSource?.date || "",
      replaced: willReplace,
      invited: false,
      publishedAt: new Date().toISOString(),
    };
    try {
      const id = await onAddAssessment(record);
      setCurrentAssessmentId(id);
      await saveToConfigLibrary(record.configLink, assessmentLink);
    } catch (e) {
      setRunError(`Published on Topin, but saving to Academy Nexus failed: ${e.message}`);
    }
    setPublished({ assessmentLink, configLink: record.configLink, label: tag, replaced: willReplace, sourceTitle: record.sourceTitle, sourceDate: record.sourceDate });
  };

  // Step 2b: publish the config reviewed in Step 2. Prefers the same tab left open for
  // review; if that was closed, the extension reopens the saved link fresh instead.
  const doPublish = async () => {
    if (cloneStatus !== "cloned") return;
    setRunError(""); setPublishStatus("publishing");
    try {
      const res = await sendToExtension("PUBLISH", { tabId: reviewTabId, fallbackUrl: reviewLink });
      if (!res?.ok) throw new Error(res?.error || "The extension could not publish this assessment.");
      if (res.tabId != null) setReviewTabId(res.tabId);
      await recordPublished(res.assessmentLink || "");
      setPublishStatus("published");
    } catch (e) {
      setPublishStatus("idle");
      setRunError(e.message);
    }
  };

  const savePastedLink = async () => {
    const link = manualLink.trim();
    if (!orgIdFromLink(link)) { setRunError("That doesn't look like a Topin assessment link (missing org_id)."); return; }
    setRunError("");
    try {
      if (currentAssessmentId) await onUpdateAssessment(currentAssessmentId, { assessmentLink: link });
      await saveToConfigLibrary(published.configLink, link);
      setPublished(p => ({ ...p, assessmentLink: link }));
    } catch (e) { setRunError(`Could not save the link: ${e.message}`); }
  };

  const doInvite = async () => {
    const assessmentId = orgIdFromLink(published?.assessmentLink);
    const candidates = examStudents.map(r => String(r.UID || r.uid || "").trim()).filter(Boolean);
    if (!assessmentId || !candidates.length) return;
    setInviteStatus("inviting"); setInviteError("");
    try {
      const idToken = await auth.currentUser.getIdToken();
      const res = await fetch("/api/invite", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ candidates, assessmentId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.failed) setInviteError(`${data.failed} of ${data.total} invites failed: ${(data.errors || []).join("; ")}`);
      if (data.sent > 0) {
        if (currentAssessmentId) await onUpdateAssessment(currentAssessmentId, { invited: true, invitedAt: new Date().toISOString(), invitedCount: data.sent });
        setInviteStatus("invited");
      } else setInviteStatus("idle");
    } catch (e) { setInviteError(e.message); setInviteStatus("idle"); }
  };

  const resumePending = (a) => {
    resetDownstream();
    setSelectedExamId(a.examId);
    setKind(a.kind);
    setCloneStatus("cloned");
    setPublishStatus("published");
    setPublished({ assessmentLink: a.assessmentLink, configLink: a.configLink, label: a.tag, replaced: a.replaced, sourceTitle: a.sourceTitle, sourceDate: a.sourceDate });
    setCurrentAssessmentId(a.id);
    setInviteStatus("idle");
  };

  return (
    <div>
      <div style={{ marginBottom: 6 }}>
        <h1 style={{ fontSize: 18, fontWeight: 900, color: C.text, margin: 0 }}>Assessment Generation</h1>
        <p style={{ color: C.muted, fontSize: 11, marginTop: 2 }}>Select exam → clone a config on Topin (title, tag & slot auto-filled, saved for review) → review & publish → invite students.</p>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>

          {/* Yet to Invite — published assessments still waiting on student invites */}
          {pendingInvites.length > 0 && (
            <Card style={{ padding: 10, background: C.yellowLight, border: "1px solid #e8d888" }}>
              <div style={{ fontWeight: 800, fontSize: 13, color: C.text, marginBottom: 6 }}>
                ⚠️ Yet to Invite ({pendingInvites.length})
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {pendingInvites.map(a => (
                  <div key={a.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, background: C.surface, borderRadius: 8, padding: "6px 10px" }}>
                    <span style={{ fontSize: 12, color: C.text, fontWeight: 600 }}>{a.examType} · {a.kind}</span>
                    <Btn variant="blue" size="sm" onClick={() => resumePending(a)}>Invite Students</Btn>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Step 1: Select Exam */}
          <Card style={{ padding: 10 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
              <StepBadge n={1} />
              <span style={{ fontWeight: 800, fontSize: 13 }}>Select Exam & Type</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 12, alignItems: "flex-end" }}>
              <Field value={selectedExamId} onChange={onSelectExam}
                options={exams.filter(e => getExamStatus(e) === "upcoming").map(e => {
                  const w = getWeek(e.mainStartDate, exams);
                  const b = getBatch(e, exams);
                  return { v: e.id, l: `${e.type}${w ? ` — W${w}` : ""}${b ? ` · B${b}` : ""}` };
                })} />
              <div style={{ display: "flex", gap: 4, background: C.surfaceAlt, borderRadius: 8, padding: 4, border: `1px solid ${C.border}` }}>
                {["Mock", "Main"].map(k => (
                  <button key={k} onClick={() => onSelectKind(k)} style={{
                    background: kind === k ? C.surface : "transparent", border: "none",
                    borderRadius: 6, padding: "7px 18px", fontWeight: kind === k ? 700 : 400, cursor: "pointer",
                    color: kind === k ? C.text : C.muted, fontFamily: "inherit", fontSize: 13,
                    boxShadow: kind === k ? "0 1px 3px rgba(0,0,0,0.08)" : "none"
                  }}>{k}</button>
                ))}
              </div>
            </div>
            {exam && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 16px", marginTop: 6, paddingTop: 6, borderTop: `1px solid ${C.border}`, fontSize: 12 }}>
                <span style={{ color: C.muted }}>Slot: <strong style={{ color: C.text }}>{slotDisplay}</strong></span>
                <span style={{ color: C.muted }}>Students: <strong style={{ color: C.blue }}>{examStudents.length}</strong></span>
                <span style={{ color: C.muted, fontFamily: "monospace", fontSize: 10 }} title={tag}>{tag}</span>
              </div>
            )}
          </Card>

          {/* Step 2: Clone on Topin */}
          {exam && (
            <Card style={{ padding: 10 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                <StepBadge n={2} />
                <span style={{ fontWeight: 800, fontSize: 13 }}>Clone on Topin</span>
              </div>

              {cloneStatus === "cloned" ? (
                <>
                  <div style={{ display: "flex", gap: 10, alignItems: "center", justifyContent: "space-between", background: C.greenLight, border: "1px solid #b8e0cc", borderRadius: 8, padding: "6px 12px", marginBottom: 6 }}>
                    <div style={{ fontSize: 13 }}>
                      <span style={{ color: C.green, fontWeight: 700 }}>✓ Cloned from </span>
                      <span style={{ fontWeight: 700, color: C.text }}>{clonedFromLabel?.title} — {fmtDate(clonedFromLabel?.date)}</span>
                    </div>
                  </div>
                  <Badge color="green">✓ Title, Tag & Time Slot filled and saved</Badge>
                  {publishStatus !== "published" && reviewLink && (
                    <div style={{ display: "flex", gap: 10, alignItems: "center", background: C.surfaceAlt, borderRadius: 8, padding: "6px 12px", marginTop: 6 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 10, color: C.muted, fontWeight: 700, letterSpacing: 0.8 }}>REVIEW BEFORE PUBLISHING</div>
                        <div style={{ fontWeight: 700, color: C.text, marginTop: 2, fontSize: 12, wordBreak: "break-all" }}>{reviewLink}</div>
                        <div style={{ color: C.muted, fontSize: 11, marginTop: 2 }}>This is your own Topin login's copy — open it, check it, edit anything before publishing. Use "Open tab" below, not a pasted copy of this link — a freshly opened copy lands one step further in, on Publish & Invite, instead of this review page.</div>
                      </div>
                      <Btn variant="ghost" size="sm" onClick={openReviewTab}>Open tab</Btn>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {cloneCandidates.length === 0 ? (
                    <div style={{ color: C.muted, fontSize: 12, padding: "4px 0" }}>No {kind} config links found for this exam type in the Config Library yet.</div>
                  ) : (
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <div style={{ flex: 1 }}>
                        <Field value={cloneKey} onChange={setCloneKey}
                          options={cloneCandidates.map(c => ({
                            v: c.key,
                            l: `${c.title} — ${fmtDate(c.date)}${c.examId === selectedExamId ? " · this exam" : ""} · ${c.assessmentLink ? "Published" : "Awaiting publish"}`
                          }))} />
                      </div>
                      {cloneSource && (
                        <a href={cloneSource.configLink} target="_blank" rel="noreferrer" title="View config link"
                          style={{ display: "inline-flex", alignItems: "center", color: C.blue, flexShrink: 0 }}>
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/><path d="M15 3h6v6M10 14L21 3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                        </a>
                      )}
                    </div>
                  )}
                  {extState !== "ready" && (
                    <div style={{ marginTop: 6, padding: "8px 10px", borderRadius: 8, background: C.yellowLight, border: "1px solid #e8d888", fontSize: 12, color: C.text }}>
                      {extState === "checking" && "Checking for the Topin automation extension…"}
                      {extState === "not_installed" && (
                        <>
                          <strong>Topin automation extension not found.</strong> Install it once from <code>/topin-extension</code> in the repo (see its README), then{" "}
                          <button onClick={checkExtension} style={{ background: "none", border: "none", padding: 0, color: C.blue, cursor: "pointer", fontFamily: "inherit", fontSize: 12, textDecoration: "underline" }}>re-check</button>.
                        </>
                      )}
                    </div>
                  )}
                  {missingForRun.length > 0 && (
                    <div style={{ marginTop: 6, fontSize: 12, color: C.red }}>Exam is missing: {missingForRun.join(", ")} — fix it in Exam Details first.</div>
                  )}
                  <div style={{ marginTop: 6 }}>
                    <Btn variant="primary" onClick={doClone} disabled={!cloneSource || cloneStatus === "cloning" || extState !== "ready" || missingForRun.length > 0}>
                      {cloneStatus === "cloning" ? "⏳ Cloning…" : "🧬 Clone Assessment"}
                    </Btn>
                  </div>
                </>
              )}
              {runError && <div style={{ marginTop: 6, fontSize: 12, color: C.red, fontWeight: 600 }}>{runError}</div>}
            </Card>
          )}

          {/* Publish — a quick action, not a numbered step */}
          {exam && cloneStatus === "cloned" && (
            publishStatus !== "published" ? (
              <div style={{ display: "flex", justifyContent: "center" }}>
                <Btn variant="green" onClick={doPublish} disabled={publishStatus === "publishing"}>
                  {publishStatus === "publishing" ? "⏳ Publishing…" : "🚀 Publish Assessment"}
                </Btn>
              </div>
            ) : (
              <div style={{ background: C.greenLight, border: "1px solid #b8e0cc", borderRadius: 10, padding: 10 }}>
                <div style={{ marginBottom: 6 }}>
                  <div style={{ fontWeight: 900, fontSize: 13, color: C.green }}>✅ Published!</div>
                  <div style={{ color: C.text, fontWeight: 700, fontSize: 12 }}>{exam?.type} · {kind}</div>
                </div>
                <div style={{ background: C.surface, borderRadius: 8, padding: "0 12px" }}>
                  {published.assessmentLink
                    ? <LinkRow label="Assessment Link" url={published.assessmentLink} copiedUrl={copiedUrl} onCopy={copyUrl} />
                    : (
                      <div style={{ padding: "8px 0", borderBottom: `1px solid ${C.border}`, fontSize: 12 }}>
                        <div style={{ color: C.red, fontWeight: 600, marginBottom: 4 }}>Topin published it, but the assessment link couldn't be read automatically. Copy it from Topin and paste it here:</div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <input value={manualLink} onChange={e => setManualLink(e.target.value)} placeholder="https://assessment.topin.tech/?org_id=…" style={inputS} />
                          <Btn variant="primary" size="sm" onClick={savePastedLink} disabled={!manualLink.trim()}>Save</Btn>
                        </div>
                      </div>
                    )}
                  <LinkRow label="Config Link" url={published.configLink} isLast copiedUrl={copiedUrl} onCopy={copyUrl} />
                </div>
                {runError && <div style={{ marginTop: 6, fontSize: 12, color: C.red, fontWeight: 600 }}>{runError}</div>}
              </div>
            )
          )}

          {/* Step 3: Invite Students */}
          {publishStatus === "published" && (
            <Card style={{ padding: 10 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                <StepBadge n={3} />
                <span style={{ fontWeight: 800, fontSize: 13, color: C.text }}>Invite Students</span>
              </div>
              {inviteStatus !== "invited" ? (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
                  <div style={{ fontSize: 12, color: C.muted }}>
                    {examStudents.length > 0 ? `${examStudents.length} student${examStudents.length === 1 ? "" : "s"} matched for this exam.` : "No student data uploaded for this exam yet."}
                  </div>
                  <Btn variant="blue" onClick={doInvite} disabled={inviteStatus === "inviting" || examStudents.length === 0 || !orgIdFromLink(published?.assessmentLink)}>
                    {inviteStatus === "inviting" ? "⏳ Inviting…" : "📨 Invite Students"}
                  </Btn>
                </div>
              ) : (
                <div style={{ fontWeight: 800, color: C.green, fontSize: 13 }}>✅ Invited — {examStudents.length} students</div>
              )}
              {inviteError && <div style={{ marginTop: 6, fontSize: 12, color: C.red, fontWeight: 600 }}>{inviteError}</div>}
            </Card>
          )}
      </div>
    </div>
  );
}

// ─── Page: Team & Roles ───────────────────────────────────────────────────────

const ROLE_OPTIONS = [
  { value: "super_admin",   label: "Super Admin",   desc: "Full access to everything" },
  { value: "admin",         label: "Admin",          desc: "Manage exams, view student data, configs, generate" },
  { value: "poc",           label: "POC",            desc: "Raise exam requests, upload student data, view configs" },
  { value: "content",       label: "Content Team",   desc: "View exams, manage configs, generate assessments" },
  { value: "interview_poc", label: "Interview POC",  desc: "Starts with Interviews-tab access only; grant more via the permissions matrix below" },
];

const PERMISSION_ROWS = [
  { group: "Exams",      action: "exam.read",    label: "View exams (Exam Details tab)" },
  { group: "Exams",      action: "exam.write",   label: "Add / edit / delete exams" },
  { group: "Exams",      action: "exam.notify",  label: "Send exam notifications" },
  { group: "Students",   action: "student.read",  label: "View student data" },
  { group: "Students",   action: "student.write", label: "Upload student data" },
  { group: "Students",   action: "student.count", label: "View student count" },
  { group: "Configs",    action: "configs.read",           label: "View configs (Config Library tab)" },
  { group: "Configs",    action: "configs.write",          label: "Add / edit configs" },
  { group: "Configs",    action: "configs.assessmentLink", label: "Edit assessment links in Config Library" },
  { group: "Generation", action: "generate",      label: "Generate assessments" },
  { group: "Results",    action: "results.read",  label: "View Results tab" },
  { group: "Results",    action: "results.write", label: "Upload / delete interview eligibility" },
  { group: "Results",    action: "resultsDirectory.read",  label: "View / download Results Directory files" },
  { group: "Results",    action: "resultsDirectory.write", label: "Upload / delete Results Directory files" },
  { group: "Interviews", action: "interviews.read", label: "View Interviews tab" },
  { group: "Interviews", action: "interviews.sync", label: "Sync interviews from the Interview Coordinator App" },
  { group: "Interviews", action: "interviews.delete", label: "Delete an interview row" },
  { group: "Drive Expenses", action: "expenses.read",  label: "View drive expenses" },
  { group: "Drive Expenses", action: "expenses.write", label: "Add / edit / delete drive expenses" },
  { group: "Admin",      action: "team",          label: "Manage team & roles", superAdminOnly: true },
];

function TeamRolesPage({ rolesList, onSetRole, onRemoveRole, currentUserEmail, livePerms, onUpdatePerm, isSuperAdmin, accessRequests = [], onApproveRequest, onRejectRequest }) {
  const [email, setEmail] = useState("");
  const [selectedRole, setSelectedRole] = useState("poc");
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [editingEmail, setEditingEmail] = useState(null);
  const [editingRole, setEditingRole] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [approvingEmail, setApprovingEmail] = useState(null);
  const [approveRole, setApproveRole] = useState("poc");

  const handleAdd = async () => {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed) { setError("Enter an email address."); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) { setError("Enter a valid email address."); return; }
    if (rolesList.find(r => r.email === trimmed)) { setError("This email already has a role assigned."); return; }
    setSaving(true);
    await onSetRole(trimmed, selectedRole);
    setEmail(""); setSaving(false); setError("");
  };

  const handleUpdateRole = async (em, role) => {
    await onSetRole(em, role);
    setEditingEmail(null);
  };

  const roleInfo = (r) => ROLE_OPTIONS.find(o => o.value === r);

  const roleColors = {
    super_admin: { bg: "#fdf2ff", border: "#d8b4fe", text: "#7e22ce" },
    admin:       { bg: "#eff6ff", border: "#93c5fd", text: "#1d4ed8" },
    poc:         { bg: "#f0fdf4", border: "#86efac", text: "#166534" },
    content:     { bg: "#fff7ed", border: "#fdba74", text: "#c2410c" },
  };

  return (
    <div>
      <div style={{ marginBottom: 28 }}>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: C.text, margin: 0 }}>Team & Roles</h1>
        <p style={{ color: C.muted, fontSize: 13, marginTop: 4 }}>Manage who has access to Academy Nexus and what they can do.</p>
      </div>

      {/* Pending access requests */}
      {isSuperAdmin && accessRequests.filter(r => r.status === "pending").length > 0 && (
        <div style={{ border: `1px solid #fde68a`, borderRadius: 12, overflow: "hidden", marginBottom: 28 }}>
          <div style={{ padding: "12px 16px", background: C.yellowLight, borderBottom: `1px solid #fde68a`, display: "flex", alignItems: "center", gap: 8 }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" stroke={C.yellow} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            <span style={{ fontSize: 12, fontWeight: 700, color: C.yellow, letterSpacing: 0.3 }}>Pending Access Requests</span>
            <span style={{ fontSize: 11, background: C.yellow, color: "#fff", borderRadius: 10, padding: "1px 8px", marginLeft: 2, fontWeight: 700 }}>{accessRequests.filter(r => r.status === "pending").length}</span>
          </div>
          {accessRequests.filter(r => r.status === "pending").map((req, i, arr) => (
            <div key={req.email} style={{ padding: "14px 16px", borderBottom: i < arr.length - 1 ? `1px solid ${C.border}` : "none", display: "flex", alignItems: "center", gap: 12, background: "#fff" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 13, color: C.text }}>{req.name}</div>
                <div style={{ fontSize: 12, color: C.muted, marginTop: 1 }}>{req.email}</div>
                <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>
                  Requested as: <strong>{ROLE_OPTIONS.find(o => o.value === req.team)?.label || req.team}</strong> · {timeAgo(req.requestedAt)}
                </div>
              </div>
              {approvingEmail === req.email ? (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                  <select value={approveRole} onChange={e => setApproveRole(e.target.value)} style={{ border: `1.5px solid ${C.border}`, borderRadius: 7, padding: "6px 10px", fontSize: 12, fontFamily: "inherit", color: C.text, background: C.surface, outline: "none" }}>
                    {ROLE_OPTIONS.filter(o => o.value !== "super_admin").map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <Btn size="sm" variant="green" onClick={async () => { await onApproveRequest(req.email, approveRole); setApprovingEmail(null); }}>Confirm</Btn>
                  <Btn size="sm" variant="secondary" onClick={() => setApprovingEmail(null)}>Cancel</Btn>
                </div>
              ) : (
                <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                  <Btn size="sm" variant="green" onClick={() => { setApprovingEmail(req.email); setApproveRole(req.team || "poc"); }}>Approve</Btn>
                  <button onClick={() => onRejectRequest(req.email)} style={{ background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 700, color: "#dc2626", cursor: "pointer", fontFamily: "inherit" }}>Reject</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Permissions matrix */}
      <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden", marginBottom: 28 }}>
        {isSuperAdmin && (
          <div style={{ padding: "8px 16px", background: C.accentLight, borderBottom: `1px solid ${C.border}`, fontSize: 11, color: C.accent, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" stroke={C.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" stroke={C.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            Click any cell to grant or revoke a permission for that role
          </div>
        )}
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ background: C.surfaceAlt }}>
              <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", borderBottom: `1px solid ${C.border}`, width: "42%" }}>Permission</th>
              {ROLE_OPTIONS.map(o => {
                const c = roleColors[o.value] || {};
                return (
                  <th key={o.value} style={{ padding: "10px 14px", textAlign: "center", borderBottom: `1px solid ${C.border}` }}>
                    <span style={{ fontSize: 11, fontWeight: 800, color: c.text, background: c.bg, border: `1px solid ${c.border}`, borderRadius: 5, padding: "3px 8px", display: "inline-block" }}>{o.label}</span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {PERMISSION_ROWS.map((row, i) => {
              const isFirstInGroup = i === 0 || PERMISSION_ROWS[i - 1].group !== row.group;
              const isLast = i === PERMISSION_ROWS.length - 1;
              const showTopBorder = isFirstInGroup && i !== 0;
              return (
                <tr key={row.action} style={{ background: "#fff" }}>
                  <td style={{ padding: "9px 16px", borderBottom: isLast ? "none" : `1px solid ${C.border}`, borderTop: showTopBorder ? `1px solid ${C.border}` : "none" }}>
                    {isFirstInGroup && (
                      <div style={{ fontSize: 10, fontWeight: 700, color: C.muted, letterSpacing: 0.6, textTransform: "uppercase", marginBottom: 2 }}>{row.group}</div>
                    )}
                    <div style={{ fontSize: 12, color: C.text, fontWeight: 500 }}>{row.label}</div>
                  </td>
                  {ROLE_OPTIONS.map(o => {
                    const rolePerms = livePerms[o.value] || [];
                    const allowed = row.superAdminOnly
                      ? o.value === "super_admin"
                      : rolePerms.includes("*") || rolePerms.includes(row.action);
                    const isEditable = isSuperAdmin && !row.superAdminOnly && o.value !== "super_admin";
                    const checkIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="8" fill="#dcfce7"/><path d="M4.5 8.5l2.5 2.5 4.5-5" stroke="#16a34a" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>;
                    const crossIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="8" fill="#f1f5f9"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#94a3b8" strokeWidth="1.8" strokeLinecap="round"/></svg>;
                    return (
                      <td key={o.value} style={{ padding: "9px 14px", textAlign: "center", borderBottom: isLast ? "none" : `1px solid ${C.border}`, borderTop: showTopBorder ? `1px solid ${C.border}` : "none" }}>
                        {isEditable ? (
                          <button
                            onClick={() => onUpdatePerm(o.value, row.action, !allowed)}
                            title={allowed ? "Click to revoke" : "Click to grant"}
                            style={{ background: "none", border: "none", cursor: "pointer", padding: 3, borderRadius: 6, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                          >
                            {allowed ? checkIcon : crossIcon}
                          </button>
                        ) : (
                          allowed ? checkIcon : crossIcon
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Add member */}
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: "18px 20px", marginBottom: 24 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase" }}>Add Team Member</div>
          <div style={{ fontSize: 11, color: C.muted }}>User must sign in with Google — no password required.</div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
          <div style={{ flex: 1 }}>
            <input
              value={email} onChange={e => { setEmail(e.target.value); setError(""); }}
              onKeyDown={e => e.key === "Enter" && handleAdd()}
              placeholder="name@nxtwave.tech"
              style={{ width: "100%", border: `1.5px solid ${error ? C.red : C.border}`, borderRadius: 8, padding: "9px 12px", fontSize: 13, fontFamily: "inherit", outline: "none", boxSizing: "border-box", color: C.text, background: C.surface }}
            />
            {error && <div style={{ fontSize: 11, color: C.red, marginTop: 4 }}>{error}</div>}
          </div>
          <select value={selectedRole} onChange={e => setSelectedRole(e.target.value)} style={{ border: `1.5px solid ${C.border}`, borderRadius: 8, padding: "9px 12px", fontSize: 13, fontFamily: "inherit", color: C.text, background: C.surface, outline: "none", cursor: "pointer", minWidth: 150 }}>
            {ROLE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <Btn onClick={handleAdd} disabled={saving}>{saving ? "Saving…" : "Add"}</Btn>
        </div>
      </div>

      {/* Members table */}
      {rolesList.length === 0 ? (
        <EmptyState icon="👥" title="No team members yet" sub="Add an email above to grant access." />
      ) : (
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ background: C.surfaceAlt }}>
                {["Member", "Role", ""].map((h, i) => (
                  <th key={i} style={{ padding: "10px 16px", textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", borderBottom: `1px solid ${C.border}` }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rolesList.map((r, i) => {
                const c = roleColors[r.role] || {};
                const info = roleInfo(r.role);
                const isLast = i === rolesList.length - 1;
                const bdr = isLast ? "none" : `1px solid ${C.border}`;
                const isSelf = r.email === currentUserEmail;
                return (
                  <tr key={r.email} style={{ background: "#fff" }}>
                    <td style={{ padding: "12px 16px", borderBottom: bdr }}>
                      <div style={{ fontWeight: 600, color: C.text }}>{r.email}</div>
                      {isSelf && <div style={{ fontSize: 10, color: C.muted, marginTop: 2 }}>You</div>}
                    </td>
                    <td style={{ padding: "12px 16px", borderBottom: bdr }}>
                      {editingEmail === r.email ? (
                        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                          <select value={editingRole} onChange={e => setEditingRole(e.target.value)} style={{ border: `1.5px solid ${C.border}`, borderRadius: 7, padding: "6px 10px", fontSize: 12, fontFamily: "inherit", color: C.text, background: C.surface, outline: "none" }}>
                            {ROLE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </select>
                          <Btn size="sm" onClick={() => handleUpdateRole(r.email, editingRole)}>Save</Btn>
                          <Btn size="sm" variant="secondary" onClick={() => setEditingEmail(null)}>Cancel</Btn>
                        </div>
                      ) : (
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span style={{ fontSize: 11, fontWeight: 700, color: c.text, background: c.bg, border: `1px solid ${c.border}`, borderRadius: 5, padding: "3px 8px" }}>{info?.label || r.role}</span>
                          {!isSelf && <button onClick={() => { setEditingEmail(r.email); setEditingRole(r.role); }} style={{ background: "none", border: "none", color: C.muted, fontSize: 11, cursor: "pointer", fontFamily: "inherit", padding: 0, fontWeight: 600 }}>Change</button>}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: "12px 16px", borderBottom: bdr, textAlign: "right" }}>
                      {!isSelf && (
                        <button onClick={() => setConfirmRemove(r)} style={{ background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 700, color: "#dc2626", cursor: "pointer", fontFamily: "inherit" }}>Remove</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {confirmRemove && (
        <Modal title="Remove Access" onClose={() => setConfirmRemove(null)} width={400}>
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: C.text, marginBottom: 4 }}>{confirmRemove.email}</div>
              <div style={{ fontSize: 13, color: C.muted }}>This will remove their access to Academy Nexus immediately. They will see the "Access not assigned" screen on next login.</div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setConfirmRemove(null)}>Cancel</Btn>
              <Btn variant="danger" onClick={async () => { await onRemoveRole(confirmRemove.email); setConfirmRemove(null); }}>Remove Access</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ─── Login Page ───────────────────────────────────────────────────────────────
// Standard two-screen auth: "Welcome back" sign-in by default, with a clear "Create an account"
// switch for first-timers. Registering creates the login (with the password they choose) and
// files the access request in one step — they land straight on the Awaiting Approval screen.
function LoginPage({ onSignIn, onRegister, onResetPassword }) {
  const [view, setView] = useState("signin"); // signin | register | reset
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [team, setTeam] = useState("poc");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [resetSent, setResetSent] = useState(false);

  const go = (v) => { setView(v); setError(""); setPassword(""); setConfirm(""); setResetSent(false); };

  const run = async (e, fn) => {
    e.preventDefault();
    setError(""); setLoading(true);
    try { await fn(); }
    catch (err) { setError(err.message && !err.code ? err.message : friendlyAuthError(err.code)); }
    finally { setLoading(false); }
  };

  const handleSignIn = (e) => run(e, () => onSignIn(email.trim(), password));
  const handleRegister = (e) => run(e, async () => {
    if (password.length < 6) throw new Error("Password must be at least 6 characters.");
    if (password !== confirm) throw new Error("Passwords don't match.");
    await onRegister(name.trim(), email.trim().toLowerCase(), team, password);
  });
  // Also how people who used to sign in with Google (no password on their account) set one.
  const handleReset = (e) => run(e, async () => { await onResetPassword(email.trim()); setResetSent(true); });

  const inputStyle = { width: "100%", border: `1.5px solid ${C.border}`, borderRadius: 8, padding: "10px 12px", fontSize: 13, fontFamily: "inherit", outline: "none", color: C.text, background: C.surface, boxSizing: "border-box" };
  const labelStyle = { fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.8, textTransform: "uppercase", display: "block", marginBottom: 5 };
  const primaryBtn = { background: C.accent, color: "#fff", border: "none", borderRadius: 9, padding: "11px 20px", fontSize: 14, fontWeight: 700, cursor: loading ? "not-allowed" : "pointer", fontFamily: "inherit", opacity: loading ? 0.7 : 1, transition: "opacity 0.15s" };
  const linkBtn = { background: "none", border: "none", padding: 0, fontSize: 13, fontWeight: 700, color: C.accent, cursor: "pointer", fontFamily: "inherit" };
  const errorBox = error && <div style={{ fontSize: 12, color: C.red, background: C.redLight, border: "1px solid #fca5a5", borderRadius: 7, padding: "8px 12px" }}>{error}</div>;
  const footer = (text, label, to) => (
    <div style={{ marginTop: 22, paddingTop: 18, borderTop: `1px solid ${C.border}`, textAlign: "center", fontSize: 13, color: C.muted }}>
      {text} <button type="button" onClick={() => go(to)} style={linkBtn}>{label}</button>
    </div>
  );

  const heading = {
    signin:   ["Welcome back", "Sign in to continue to Academy Nexus"],
    register: ["Create your account", "First time here? Register and an admin will approve your access."],
    reset:    ["Set a new password", "We'll email you a link. Use this too if you used to sign in with Google."],
  }[view];

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: "'Sora', 'Segoe UI', sans-serif", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 16, padding: "36px 36px 28px", width: "100%", maxWidth: 420, boxShadow: "0 4px 24px rgba(0,0,0,0.07)" }}>
        <div style={{ textAlign: "center", marginBottom: 26 }}>
          <div style={{ width: 48, height: 48, background: C.accent, borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px", fontWeight: 900, fontSize: 18, color: "#fff", letterSpacing: -0.5 }}>AN</div>
          <div style={{ fontWeight: 900, fontSize: 21, color: C.text, marginBottom: 6 }}>{heading[0]}</div>
          <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.5 }}>{heading[1]}</div>
        </div>

        {view === "signin" && (
          <>
            <form onSubmit={handleSignIn} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div><label style={labelStyle}>Email</label><input type="email" value={email} onChange={e => setEmail(e.target.value)} required autoComplete="email" placeholder="you@nxtwave.tech" style={inputStyle} /></div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <label style={labelStyle}>Password</label>
                  <button type="button" onClick={() => go("reset")} style={{ ...linkBtn, fontSize: 12, fontWeight: 600 }}>Forgot password?</button>
                </div>
                <input type="password" value={password} onChange={e => setPassword(e.target.value)} required autoComplete="current-password" placeholder="••••••••" style={inputStyle} />
              </div>
              {errorBox}
              <button type="submit" disabled={loading} style={primaryBtn}>{loading ? "Signing in…" : "Sign in"}</button>
            </form>
            {footer("New to Academy Nexus?", "Create an account", "register")}
          </>
        )}

        {view === "register" && (
          <>
            <form onSubmit={handleRegister} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div><label style={labelStyle}>Full Name</label><input type="text" value={name} onChange={e => setName(e.target.value)} required autoComplete="name" placeholder="Your name" style={inputStyle} /></div>
              <div><label style={labelStyle}>Work Email</label><input type="email" value={email} onChange={e => setEmail(e.target.value)} required autoComplete="email" placeholder="you@nxtwave.tech" style={inputStyle} /></div>
              <div>
                <label style={labelStyle}>Team</label>
                <select value={team} onChange={e => setTeam(e.target.value)} style={{ ...inputStyle, cursor: "pointer" }}>
                  <option value="poc">POC Team</option>
                  <option value="admin">Admin</option>
                  <option value="content">Content Team</option>
                  <option value="interview_poc">Interview POC</option>
                </select>
              </div>
              <div><label style={labelStyle}>Create Password</label><input type="password" value={password} onChange={e => setPassword(e.target.value)} required autoComplete="new-password" placeholder="At least 6 characters" style={inputStyle} /></div>
              <div><label style={labelStyle}>Confirm Password</label><input type="password" value={confirm} onChange={e => setConfirm(e.target.value)} required autoComplete="new-password" placeholder="Re-enter password" style={inputStyle} /></div>
              {errorBox}
              <button type="submit" disabled={loading} style={primaryBtn}>{loading ? "Creating account…" : "Create account & request access"}</button>
            </form>
            {footer("Already have an account?", "Sign in", "signin")}
          </>
        )}

        {view === "reset" && !resetSent && (
          <>
            <form onSubmit={handleReset} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div><label style={labelStyle}>Email</label><input type="email" value={email} onChange={e => setEmail(e.target.value)} required autoComplete="email" placeholder="you@nxtwave.tech" style={inputStyle} /></div>
              {errorBox}
              <button type="submit" disabled={loading} style={primaryBtn}>{loading ? "Sending…" : "Send link"}</button>
            </form>
            {footer("Remembered it?", "Back to sign in", "signin")}
          </>
        )}

        {view === "reset" && resetSent && (
          <div style={{ textAlign: "center" }}>
            <div style={{ width: 52, height: 52, background: C.greenLight, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px", color: C.green, fontSize: 22, fontWeight: 900 }}>✓</div>
            <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6, marginBottom: 20 }}>If <strong>{email.trim()}</strong> has an account, a link to set your password is on its way. Check spam too, then sign in with the new password.</div>
            <button onClick={() => go("signin")} style={{ ...primaryBtn, padding: "10px 24px", fontSize: 13 }}>Back to sign in</button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── App Shell ────────────────────────────────────────────────────────────────

const NAV = [
  { id: "exams",    label: "Exam Details",         icon: "📋" },
  { id: "configs",  label: "Config Library",        icon: "🗂️" },
  { id: "generate", label: "Assessment Generation", icon: "🚀" },
  { id: "results",  label: "Results",               icon: "🏆" },
  { id: "interviews", label: "Interviews",          icon: "🎤" },
  { id: "expenses", label: "Drive Expenses",        icon: "💰" },
  { id: "team",     label: "Team & Roles",          icon: "🔑" },
];

export default function App() {
  const [page, setPage] = useState("exams");
  const [exams, setExams] = useState([]);
  const [uploads, setUploads] = useState([]);
  const [configEntries, setConfigEntries] = useState([]);
  const [publishedAssessments, setPublishedAssessments] = useState([]);
  const [results, setResults] = useState([]);
  const [eligibility, setEligibility] = useState([]);
  const [eligibilityUploads, setEligibilityUploads] = useState([]);
  const [cohorts, setCohorts] = useState([]);
  const [resultsFiles, setResultsFiles] = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [domainLists, setDomainLists] = useState({});
  const [rolesList, setRolesList] = useState([]);
  const [livePerms, setLivePerms] = useState(PERMISSIONS);
  const [notifications, setNotifications] = useState([]);
  const [accessRequests, setAccessRequests] = useState([]);
  const [currentUser, setCurrentUser] = useState(undefined); // undefined=loading, null=signed out

  useEffect(() => {
    return onAuthStateChanged(auth, async (firebaseUser) => {
      if (!firebaseUser) { setCurrentUser(null); return; }
      try {
        const roleDoc = await getDoc(doc(db, "roles", firebaseUser.email));
        const role = roleDoc.exists() ? roleDoc.data().role : null;
        setCurrentUser({ email: firebaseUser.email, displayName: firebaseUser.displayName, photoURL: firebaseUser.photoURL, role });
      } catch (err) {
        console.error("Failed to load role for", firebaseUser.email, err);
        setCurrentUser({ email: firebaseUser.email, displayName: firebaseUser.displayName, photoURL: firebaseUser.photoURL, role: null });
      }
    });
  }, []);

  const handleSignOut = () => signOut(auth);
  const handleEmailSignIn = (email, password) => signInWithEmailAndPassword(auth, email, password);
  // Creates the login with the user's chosen password and files their access request. An
  // earlier version filed the request without an account, so a request may already exist —
  // the rules don't let a user overwrite it, so only create one if it's missing.
  const handleRegister = async (name, email, team, password) => {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(cred.user, { displayName: name });
    const reqRef = doc(db, "accessRequests", email);
    if (!(await getDoc(reqRef)).exists()) {
      await setDoc(reqRef, { name, email, team, requestedAt: new Date().toISOString(), status: "pending" });
    }
  };

  // Keyed on the signed-in email: listeners opened while signed out are rejected by the security
  // rules and never recover, so (re)subscribe once someone signs in or registers.
  const signedInEmail = currentUser?.email;
  useEffect(() => {
    if (!signedInEmail) return;
    const unsubs = [
      onSnapshot(collection(db, "exams"), snap =>
        setExams(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "uploads"), snap =>
        setUploads(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "configEntries"), snap =>
        setConfigEntries(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "assessments"), snap =>
        setPublishedAssessments(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "results"), snap =>
        setResults(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "interviewEligibility"), snap =>
        setEligibility(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "eligibilityUploads"), snap =>
        setEligibilityUploads(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      // Needs its own match block in firestore.rules (added 2026-11-13) — logged rather than
      // thrown so the rest of the app keeps working until the rules are published.
      onSnapshot(collection(db, "cohorts"), snap =>
        setCohorts(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || "").localeCompare(b.name || ""))),
        err => console.error("cohorts listener failed:", err)
      ),
      onSnapshot(collection(db, "resultsFiles"), snap =>
        setResultsFiles(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "driveExpenses"), snap =>
        setExpenses(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "roles"), snap =>
        setRolesList(snap.docs.map(d => ({ email: d.id, ...d.data() })))
      ),
      onSnapshot(collection(db, "notifications"), snap =>
        setNotifications(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)))
      ),
      onSnapshot(collection(db, "accessRequests"), snap =>
        setAccessRequests(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt)))
      ),
      onSnapshot(doc(db, "settings", "competencyDomains"), snap =>
        setDomainLists(snap.exists() ? snap.data() : {})
      ),
      onSnapshot(doc(db, "settings", "permissions"), snap => {
        let data = snap.exists() ? snap.data() : PERMISSIONS;
        if (!snap.exists()) {
          data = { ...PERMISSIONS, _toppedUp: NEW_PERMISSION_ACTIONS };
          setDoc(doc(db, "settings", "permissions"), data);
        } else {
          // Only top up an action the FIRST time it's ever seen (tracked in _toppedUp) —
          // otherwise a role that's missing an action forever looks "missing" and gets it
          // re-added on every snapshot, silently undoing an admin's manual revoke.
          const seeded = data._toppedUp || [];
          const pending = NEW_PERMISSION_ACTIONS.filter(a => !seeded.includes(a));
          if (pending.length) {
            const topped = {};
            for (const role of Object.keys(PERMISSIONS)) {
              const current = data[role] || [];
              const missing = current.includes("*") ? [] : pending.filter(a => !current.includes(a));
              topped[role] = missing.length ? [...current, ...missing] : current;
            }
            data = { ...data, ...topped, _toppedUp: [...seeded, ...pending] };
            setDoc(doc(db, "settings", "permissions"), data, { merge: true });
          }
        }
        activePermissions = data;
        setLivePerms(data);
      }),
    ];
    return () => unsubs.forEach(u => u());
  }, [signedInEmail]);

  // When admin grants a role to a pending user who's already signed in, update currentUser without requiring a page reload
  useEffect(() => {
    if (!currentUser || currentUser.role) return;
    const found = rolesList.find(r => r.email === currentUser.email);
    if (found) setCurrentUser(prev => ({ ...prev, role: found.role }));
  }, [rolesList, currentUser]);

  // Keep a ref so the reminder effect can read current notifications without it being a dependency
  const notificationsRef = useRef([]);
  useEffect(() => { notificationsRef.current = notifications; }, [notifications]);

  // Auto-generate "config link needed" reminders for exams 4 days away that are missing config links
  useEffect(() => {
    if (!exams.length || !configEntries) return;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    for (const exam of exams) {
      if (exam.cancelled) continue;
      const examDate = new Date(exam.mainStartDate + "T00:00:00");
      const daysAway = Math.round((examDate - today) / (1000 * 60 * 60 * 24));
      if (daysAway !== 4) continue;
      const entry = configEntries.find(ce => ce.examId === exam.id);
      const mockPairs = Array.isArray(entry?.mock) ? entry.mock : [];
      const mainPairs = Array.isArray(entry?.main) ? entry.main : [];
      const hasMockConfig = mockPairs.some(p => p.configLink);
      const hasMainConfig = mainPairs.some(p => p.configLink);
      if (hasMockConfig && hasMainConfig) continue;
      if (notificationsRef.current.some(n => n.type === "config_link_reminder" && n.examId === exam.id)) continue;
      addDoc(collection(db, "notifications"), {
        type: "config_link_reminder",
        examId: exam.id,
        summary: `Config link needed: ${exam.type} exam is in 4 days (${fmtDate(exam.mainStartDate)})`,
        createdAt: new Date().toISOString(),
        read: false,
      });
    }
  }, [exams, configEntries]);

  const onSaveExam = async (form, editingId) => {
    if (editingId) {
      await updateDoc(doc(db, "exams", editingId), { ...form, notifiedOps: false, notifiedContent: false, notifiedAt: null });
      return editingId;
    } else {
      const ref = await addDoc(collection(db, "exams"), { ...form, status: "upcoming" });
      return ref.id;
    }
  };

  const onToggleExamStatus = async (exam) => {
    await updateDoc(doc(db, "exams", exam.id), {
      status: exam.status === "completed" ? "upcoming" : "completed",
    });
  };

  const onAddUpload = async (uploadData) => {
    await addDoc(collection(db, "uploads"), uploadData);
  };

  const onDeleteUpload = async (id) => {
    await deleteDoc(doc(db, "uploads", id));
  };

  const onSaveTabDomains = async (tab, domains) => {
    await setDoc(doc(db, "settings", "competencyDomains"), { byTab: { [tab]: domains } }, { merge: true });
  };

  const onDeleteExam = async (id) => {
    await deleteDoc(doc(db, "exams", id));
  };

  const onSaveExpense = async (examId, categories, status) => {
    const exam = exams.find(e => e.id === examId);
    const existing = expenses.find(e => e.id === examId);
    await setDoc(doc(db, "driveExpenses", examId), {
      examId,
      examType: exam?.type || null,
      status,
      categories,
      createdAt: existing?.createdAt || new Date().toISOString(),
      createdBy: existing?.createdBy || currentUser?.email || "",
      updatedAt: new Date().toISOString(),
      updatedBy: currentUser?.email || "",
    }, { merge: true });
  };

  const onDeleteExpense = async (examId) => {
    const rec = expenses.find(e => e.id === examId);
    if (rec) {
      const paths = Object.values(rec.categories || {}).flatMap(c => (c.items || []).map(i => i.receiptPath).filter(Boolean));
      await Promise.all(paths.map(deleteReceipt));
    }
    await deleteDoc(doc(db, "driveExpenses", examId));
  };

  const onUndoDelete = async (exam) => {
    const { id, ...data } = exam;
    await setDoc(doc(db, "exams", id), data);
  };

  const onCancelExam = async (examId, cancelled) => {
    await updateDoc(doc(db, "exams", examId), { cancelled });
  };

  const onNotify = async (examId, notifyContent = false) => {
    if (examId) {
      try {
        await updateDoc(doc(db, "exams", examId), {
          notifiedOps: true,
          notifiedAt: new Date().toISOString(),
          ...(notifyContent ? { notifiedContent: true } : {}),
        });
      } catch (e) {
        // Firestore update failed — notification still considered sent in UI
      }
    }
  };

  const onSaveConfigEntry = async (form) => {
    await addDoc(collection(db, "configEntries"), { ...form, createdAt: new Date().toISOString() });
  };

  const onUpdateConfigEntry = async (id, form) => {
    await updateDoc(doc(db, "configEntries", id), { ...form });
  };

  const onDeleteConfigEntry = async (id) => {
    await deleteDoc(doc(db, "configEntries", id));
  };

  const onAddAssessment = async (data) => {
    const ref = await addDoc(collection(db, "assessments"), data);
    return ref.id;
  };

  const onUpdateAssessment = async (id, data) => {
    await updateDoc(doc(db, "assessments", id), data);
  };

  const onSaveResult = async (data) => {
    await addDoc(collection(db, "results"), { ...data, interviewStatus: "not_sent", importedAt: new Date().toISOString() });
  };
  const onUpdateResult = async (id, data) => {
    await updateDoc(doc(db, "results", id), data);
  };
  const onDeleteResult = async (id) => {
    await deleteDoc(doc(db, "results", id));
  };
  // Doc ids are deterministic (studentId + template slot, see eligibilityDocId), so a re-upload
  // overwrites the same student's status for that template instead of duplicating it. Batched in
  // chunks under Firestore's 500-writes-per-batch cap, since eligibility lists run to hundreds.
  // Each upload also gets its own eligibilityUploads doc holding a snapshot of exactly the rows it
  // wrote, so any past upload can be re-downloaded as-is even after later uploads overwrite the
  // live per-student docs.
  // cohortId (optional) tags every student in the file; a re-upload replaces a student's cohort
  // like it replaces their other details, including one set by hand (cohortManual).
  const onImportEligibility = async (records, { fileName, cohortId }) => {
    const uploadedAt = new Date().toISOString();
    const uploadRef = await addDoc(collection(db, "eligibilityUploads"), {
      fileName, uploadedAt, uploadedBy: currentUser?.email || "", cohortId: cohortId || null,
      rowCount: records.length,
      eligibleCount: records.filter(r => r.data.eligible).length,
      templateSlots: [...new Set(records.map(r => r.data.templateSlot))],
      rows: records.map(r => ({ studentId: r.data.studentId, name: r.data.name, phone: r.data.phone || "", email: r.data.email, templateSlot: r.data.templateSlot, eligible: r.data.eligible })),
    });
    for (let i = 0; i < records.length; i += 450) {
      const batch = writeBatch(db);
      records.slice(i, i + 450).forEach(r => batch.set(doc(db, "interviewEligibility", r.id), { ...r.data, importedAt: uploadedAt, uploadId: uploadRef.id, cohortId: cohortId || null, cohortManual: false }, { merge: true }));
      await batch.commit();
    }
  };
  const onDeleteEligibility = async (id) => {
    await deleteDoc(doc(db, "interviewEligibility", id));
  };

  // Cohorts: a shared list of names students are tagged with (by id, so a rename carries over to
  // everyone tagged). In-use cohorts are archived rather than deleted — see ManageCohortsModal.
  const onAddCohort = async (name) => {
    await addDoc(collection(db, "cohorts"), { name, archived: false, createdAt: new Date().toISOString(), createdBy: currentUser?.email || "" });
  };
  const onUpdateCohort = async (id, patch) => {
    await updateDoc(doc(db, "cohorts", id), patch);
  };
  const onDeleteCohort = async (id) => {
    await deleteDoc(doc(db, "cohorts", id));
  };
  const writeEligibilityPatches = async (ids, patch) => {
    for (let i = 0; i < ids.length; i += 450) {
      const batch = writeBatch(db);
      ids.slice(i, i + 450).forEach(id => batch.update(doc(db, "interviewEligibility", id), patch));
      await batch.commit();
    }
  };
  // Tags every student currently on the list through this upload. Students whose cohort was set
  // by hand keep it unless overwriteManual.
  const onSetUploadCohort = async (upload, cohortId, { overwriteManual }) => {
    await updateDoc(doc(db, "eligibilityUploads", upload.id), { cohortId: cohortId || null });
    const ids = eligibility.filter(e => e.uploadId === upload.id && (overwriteManual || !e.cohortManual)).map(e => e.id);
    await writeEligibilityPatches(ids, { cohortId: cohortId || null, cohortManual: false });
  };
  const onSetStudentsCohort = async (ids, cohortId) => {
    await writeEligibilityPatches(ids, { cohortId: cohortId || null, cohortManual: true });
  };
  // Rebuilds the live interviewEligibility docs for the given student+template ids from whichever
  // non-deleted upload most recently contained each one; an id no active upload contains is
  // removed. onlyExisting skips ids with no live doc, so deleting an upload never brings back a
  // student someone already removed by hand from the Students view.
  const syncEligibilityFromUploads = async (ids, uploads, { onlyExisting }) => {
    const liveIds = new Set(eligibility.map(e => e.id));
    const active = uploads.map(u => ({
      u, byId: new Map((u.rows || []).filter(r => !uploadPartDeletion(u, r.templateSlot)).map(r => [eligibilityDocId(r.studentId, r.templateSlot), r])),
    }));
    const ops = [];
    for (const id of new Set(ids)) {
      if (onlyExisting && !liveIds.has(id)) continue;
      let best = null;
      for (const a of active) {
        const row = a.byId.get(id);
        if (row && (!best || (a.u.uploadedAt || "") > (best.u.uploadedAt || ""))) best = { u: a.u, row };
      }
      ops.push(best
        ? (b) => b.set(doc(db, "interviewEligibility", id), { ...best.row, phone: best.row.phone || "", eligible: true, importedAt: best.u.uploadedAt, uploadId: best.u.id, cohortId: best.u.cohortId || null, cohortManual: false })
        : (b) => b.delete(doc(db, "interviewEligibility", id)));
    }
    for (let i = 0; i < ops.length; i += 450) {
      const batch = writeBatch(db);
      ops.slice(i, i + 450).forEach(op => op(batch));
      await batch.commit();
    }
  };
  const partRowIds = (u, slotKey) => (u.rows || []).filter(r => r.templateSlot === slotKey).map(r => eligibilityDocId(r.studentId, r.templateSlot));
  // Deletes one template's students from an upload (soft — restorable for 30 days).
  const onDeleteEligibilityUploadPart = async (upload, slotKey) => {
    const info = { deletedAt: new Date().toISOString(), deletedBy: currentUser?.email || "" };
    const key = uploadPartKey(slotKey);
    await updateDoc(doc(db, "eligibilityUploads", upload.id), { [`deletedTemplates.${key}`]: info });
    const after = eligibilityUploads.map(u => (u.id === upload.id ? { ...u, deletedTemplates: { ...(u.deletedTemplates || {}), [key]: info } } : u));
    await syncEligibilityFromUploads(partRowIds(upload, slotKey), after, { onlyExisting: true });
  };
  const onRestoreEligibilityUploadPart = async (upload, slotKey) => {
    const key = uploadPartKey(slotKey);
    let patch, nextDeleted;
    if (upload.deletedAt) {
      // Whole-file deletion from before per-template deletes existed: convert it to per-template
      // entries for the other templates, so only this one comes back.
      nextDeleted = {};
      for (const sl of uploadSlots(upload)) if (sl !== slotKey) nextDeleted[uploadPartKey(sl)] = { deletedAt: upload.deletedAt, deletedBy: upload.deletedBy || "" };
      patch = { deletedAt: null, deletedBy: null, deletedTemplates: nextDeleted };
    } else {
      nextDeleted = { ...(upload.deletedTemplates || {}) };
      delete nextDeleted[key];
      patch = { [`deletedTemplates.${key}`]: deleteField() };
    }
    await updateDoc(doc(db, "eligibilityUploads", upload.id), patch);
    const after = eligibilityUploads.map(u => (u.id === upload.id ? { ...u, deletedAt: null, deletedTemplates: nextDeleted } : u));
    await syncEligibilityFromUploads(partRowIds(upload, slotKey), after, { onlyExisting: false });
  };
  // Permanently drops templates whose 30 days are up: their rows leave the upload's snapshot,
  // and the upload doc itself goes once no template is left in it.
  const onPurgeEligibilityUploadParts = async (upload, slotKeys) => {
    const purge = new Set(slotKeys);
    const ref = doc(db, "eligibilityUploads", upload.id);
    const remaining = uploadSlots(upload).filter(sl => !purge.has(sl));
    if (remaining.length === 0) return deleteDoc(ref);
    const rows = (upload.rows || []).filter(r => !purge.has(r.templateSlot));
    const patch = { rows, rowCount: rows.length, eligibleCount: rows.length, templateSlots: remaining };
    purge.forEach(sl => { patch[`deletedTemplates.${uploadPartKey(sl)}`] = deleteField(); });
    await updateDoc(ref, patch);
  };
  // Chunks are written before the metadata doc, so the listener never shows a file whose rows
  // aren't there yet. Afterwards, any eligible student still missing a Name / Mobile / Email gets
  // the blanks filled from this file (existing values are never overwritten).
  const onUploadResultsFile = async ({ fileName, headers, rows, cols, examName, examDate }) => {
    const pick = (r, i) => (i >= 0 ? (r[i] || "").trim() : "");
    const students = rows.map(r => [pick(r, cols.uid), pick(r, cols.name), pick(r, cols.phone), pick(r, cols.email)]).filter(st => normUid(st[0]));
    const rowChunks = chunkByBytes(rows);
    const studentChunks = chunkByBytes(students);
    const ref = doc(collection(db, "resultsFiles"));
    for (let i = 0; i < rowChunks.length; i++) await setDoc(doc(db, "resultsFiles", ref.id, "rows", String(i)), { data: JSON.stringify(rowChunks[i]) });
    for (let i = 0; i < studentChunks.length; i++) await setDoc(doc(db, "resultsFiles", ref.id, "students", String(i)), { data: JSON.stringify(studentChunks[i]) });
    const byUid = new Map(students.map(st => [normUid(st[0]), st]));
    const colName = (i) => (i >= 0 ? headers[i] : "");
    await setDoc(ref, {
      fileName, examName: (examName || "").trim(), examDate: examDate || "",
      uploadedAt: new Date().toISOString(), uploadedBy: currentUser?.email || "",
      headers, rowCount: rows.length, studentCount: byUid.size,
      cols: { uid: colName(cols.uid), name: colName(cols.name), phone: colName(cols.phone), email: colName(cols.email) },
      rowChunks: rowChunks.length, studentChunks: studentChunks.length,
    });
    const updates = [];
    for (const e of eligibility) {
      const st = byUid.get(normUid(e.studentId));
      if (!st) continue;
      const patch = {};
      if (!(e.name || "").trim() && st[1]) patch.name = st[1];
      if (!(e.phone || "").trim() && st[2]) patch.phone = st[2];
      if (!(e.email || "").trim() && st[3]) patch.email = st[3];
      if (Object.keys(patch).length) updates.push([e.id, patch]);
    }
    for (let i = 0; i < updates.length; i += 450) {
      const batch = writeBatch(db);
      updates.slice(i, i + 450).forEach(([id, patch]) => batch.update(doc(db, "interviewEligibility", id), patch));
      await batch.commit();
    }
    return { studentCount: byUid.size, backfilled: updates.length };
  };
  const onUpdateResultsFile = async (f, patch) => {
    await updateDoc(doc(db, "resultsFiles", f.id), patch);
  };
  const onDeleteResultsFile = async (f) => {
    await updateDoc(doc(db, "resultsFiles", f.id), { deletedAt: new Date().toISOString(), deletedBy: currentUser?.email || "" });
  };
  const onRestoreResultsFile = async (f) => {
    await updateDoc(doc(db, "resultsFiles", f.id), { deletedAt: null, deletedBy: null });
  };
  const onPurgeResultsFile = async (f) => {
    for (let i = 0; i < (f.rowChunks || 0); i++) await deleteDoc(doc(db, "resultsFiles", f.id, "rows", String(i)));
    for (let i = 0; i < (f.studentChunks || 0); i++) await deleteDoc(doc(db, "resultsFiles", f.id, "students", String(i)));
    await deleteDoc(doc(db, "resultsFiles", f.id));
  };
  const onSendToInterview = async (students) => {
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch("/api/send-to-interview", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ students }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to send students to interview");
    return data;
  };

  const onSetRole = async (email, role) => {
    await setDoc(doc(db, "roles", email), { role });
  };
  const onRemoveRole = async (email) => {
    await deleteDoc(doc(db, "roles", email));
    await deleteDoc(doc(db, "accessRequests", email));
  };
  const onApproveRequest = async (email, role) => {
    await setDoc(doc(db, "roles", email), { role });
    await updateDoc(doc(db, "accessRequests", email), { status: "approved" });
  };
  const onRejectRequest = async (email) => {
    await updateDoc(doc(db, "accessRequests", email), { status: "rejected" });
  };
  const onUpdatePerm = async (targetRole, action, grant) => {
    const current = (livePerms[targetRole] || []).filter(a => a !== action);
    const updated = grant ? [...current, action] : current;
    await setDoc(doc(db, "settings", "permissions"), { ...livePerms, [targetRole]: updated });
  };
  const onAddNotification = async (data) => {
    await addDoc(collection(db, "notifications"), data);
  };
  const onMarkNotifRead = async (id) => {
    await updateDoc(doc(db, "notifications", id), { read: true });
  };
  const onMarkAllNotifsRead = async () => {
    await Promise.all(notifications.filter(n => !n.read).map(n => updateDoc(doc(db, "notifications", n.id), { read: true })));
  };

  const upcomingCount = exams.filter(e => getExamStatus(e) === "upcoming").length;
  const role = currentUser?.role;
  const visibleNav = NAV.filter(n => {
    if (n.id === "exams")      return can(role, "exam.read");
    if (n.id === "configs")    return can(role, "configs.read") || can(role, "configs.write");
    if (n.id === "generate")   return can(role, "generate");
    if (n.id === "results")    return can(role, "results.read") || can(role, "results.write");
    if (n.id === "interviews") return can(role, "interviews.read");
    if (n.id === "expenses")   return can(role, "expenses.read");
    if (n.id === "team")       return role === "super_admin";
    return true;
  });

  // If the current page isn't in this role's visible nav (e.g. just switched roles, or the
  // default "exams" page isn't accessible to a tab-restricted role), fall back to the first
  // tab they do have access to instead of rendering a blank content area.
  useEffect(() => {
    if (role && visibleNav.length && !visibleNav.some(n => n.id === page)) {
      setPage(visibleNav[0].id);
    }
  }, [role, page, visibleNav.map(n => n.id).join(",")]);

  if (currentUser === undefined) {
    return (
      <div style={{ minHeight: "100vh", background: C.bg, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Sora', 'Segoe UI', sans-serif" }}>
        <div style={{ width: 32, height: 32, border: `3px solid ${C.accent}`, borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
      </div>
    );
  }

  if (!currentUser) {
    return <LoginPage onSignIn={handleEmailSignIn} onRegister={handleRegister} onResetPassword={email => sendPasswordResetEmail(auth, email)} />;
  }

  if (!role) {
    const accessReq = accessRequests.find(r => r.email === currentUser.email);
    const isPending = accessReq?.status === "pending";
    const isRejected = accessReq?.status === "rejected";
    return (
      <div style={{ minHeight: "100vh", background: C.bg, fontFamily: "'Sora', 'Segoe UI', sans-serif", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 16, padding: "40px", textAlign: "center", width: 400, maxWidth: "calc(100vw - 40px)" }}>
          {isPending ? (
            <>
              <div style={{ width: 56, height: 56, background: C.yellowLight, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 18px", fontSize: 26 }}>⏳</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: C.text, marginBottom: 8 }}>Awaiting Approval</div>
              <div style={{ fontSize: 13, color: C.muted, marginBottom: 6, lineHeight: 1.6 }}>
                Hi <strong>{accessReq.name}</strong>, your request as <strong>{ROLE_OPTIONS.find(o => o.value === accessReq.team)?.label || accessReq.team}</strong> is pending.
              </div>
              <div style={{ fontSize: 12, color: C.muted, marginBottom: 24 }}>An admin will review your request shortly. This page will update automatically once you're approved — no need to refresh.</div>
            </>
          ) : isRejected ? (
            <>
              <div style={{ width: 56, height: 56, background: C.redLight, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 18px", fontSize: 24, color: C.red, fontWeight: 900 }}>✕</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: C.text, marginBottom: 8 }}>Request Not Approved</div>
              <div style={{ fontSize: 13, color: C.muted, marginBottom: 24, lineHeight: 1.6 }}>Your access request was not approved. Contact an admin if you think this is a mistake.</div>
            </>
          ) : (
            <>
              <div style={{ fontSize: 36, marginBottom: 18 }}>🔒</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: C.text, marginBottom: 8 }}>Access Not Assigned</div>
              <div style={{ fontSize: 13, color: C.muted, marginBottom: 24, lineHeight: 1.6 }}>Your account <strong>{currentUser.email}</strong> has not been assigned a role yet. Sign out and choose <strong>Create an account</strong> to request access.</div>
            </>
          )}
          <button onClick={handleSignOut} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 20px", fontSize: 13, fontWeight: 600, color: C.muted, cursor: "pointer", fontFamily: "inherit" }}>Sign out</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: "'Sora', 'Segoe UI', sans-serif", color: C.text, display: "flex" }}>
      {/* Left sidebar */}
      <div style={{ width: 230, background: C.surface, borderRight: `1px solid ${C.border}`, display: "flex", flexDirection: "column", position: "fixed", top: 0, left: 0, height: "100vh", zIndex: 100 }}>
        {/* Logo */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "20px 18px", borderBottom: `1px solid ${C.border}` }}>
          <img src="/logo-mark.png" alt="Academy Nexus" style={{ width: 36, height: "auto", flexShrink: 0, objectFit: "contain" }} />
          <div>
            <div style={{ fontWeight: 900, fontSize: 13, letterSpacing: -0.3 }}>Academy Nexus</div>
            <div style={{ fontSize: 10, color: C.muted, fontWeight: 600, letterSpacing: 0.5 }}>ASSESSMENT PLATFORM</div>
          </div>
        </div>

        {/* Nav items */}
        <nav style={{ padding: "12px 10px", flex: 1, display: "flex", flexDirection: "column", gap: 2 }}>
          {visibleNav.map(n => (
            <button key={n.id} onClick={() => setPage(n.id)} style={{
              width: "100%", display: "flex", alignItems: "center", gap: 10,
              background: page === n.id ? C.accentLight : "transparent",
              border: "none", borderRadius: 8,
              padding: "10px 14px", fontSize: 13, fontWeight: page === n.id ? 700 : 500,
              color: page === n.id ? C.accent : C.muted, cursor: "pointer", fontFamily: "inherit",
              textAlign: "left", transition: "all 0.15s"
            }}>
              <span style={{ fontSize: 16 }}>{n.icon}</span>
              <span style={{ flex: 1 }}>{n.label}</span>
              {n.id === "exams" && upcomingCount > 0 && (
                <span style={{ background: C.accent, color: "#fff", borderRadius: 10, padding: "1px 7px", fontSize: 10, fontWeight: 800 }}>{upcomingCount}</span>
              )}
            </button>
          ))}
        </nav>

        {/* User info + sign out */}
        <div style={{ padding: "14px 16px", borderTop: `1px solid ${C.border}` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
            {currentUser.photoURL
              ? <img src={currentUser.photoURL} style={{ width: 28, height: 28, borderRadius: "50%", flexShrink: 0 }} />
              : <div style={{ width: 28, height: 28, background: C.accentLight, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: C.accent, fontWeight: 800, flexShrink: 0 }}>{(currentUser.displayName?.[0] || currentUser.email?.[0] || "?").toUpperCase()}</div>}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{currentUser.displayName || currentUser.email}</div>
              <div style={{ fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>{role.replace("_", " ")}</div>
            </div>
          </div>
          <button onClick={handleSignOut} style={{ width: "100%", background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px", fontSize: 11, fontWeight: 600, color: C.muted, cursor: "pointer", fontFamily: "inherit" }}>Sign out</button>
        </div>
      </div>

      {/* Main content */}
      <div style={{ marginLeft: 230, flex: 1, minWidth: 0 }}>
        <div style={{ padding: "32px 32px" }}>
          {page === "exams" && <ExamDetailsPage domainLists={domainLists} onSaveTabDomains={onSaveTabDomains} exams={exams} onSaveExam={onSaveExam} onDeleteExam={onDeleteExam} onUndoDelete={onUndoDelete} onNotify={onNotify} onCancelExam={onCancelExam} uploads={uploads} onAddUpload={onAddUpload} onDeleteUpload={onDeleteUpload} role={role} notifications={notifications} onAddNotification={onAddNotification} onMarkNotifRead={onMarkNotifRead} onMarkAllNotifsRead={onMarkAllNotifsRead} currentUserEmail={currentUser?.email} expenses={expenses} onSaveExpense={onSaveExpense} />}
          {page === "configs" && <ConfigLibraryPage configEntries={configEntries} onSaveConfigEntry={onSaveConfigEntry} onUpdateConfigEntry={onUpdateConfigEntry} onDeleteConfigEntry={onDeleteConfigEntry} exams={exams} role={role} notifications={notifications} onAddNotification={onAddNotification} onMarkNotifRead={onMarkNotifRead} onMarkAllNotifsRead={onMarkAllNotifsRead} currentUserEmail={currentUser?.email} />}
          {page === "generate" && <AssessmentGenPage exams={exams} configEntries={configEntries} uploads={uploads} assessments={publishedAssessments} onAddAssessment={onAddAssessment} onUpdateAssessment={onUpdateAssessment} onSaveConfigEntry={onSaveConfigEntry} onUpdateConfigEntry={onUpdateConfigEntry} />}
          {page === "results" && <ResultsPage results={results} onSaveResult={onSaveResult} onUpdateResult={onUpdateResult} onDeleteResult={onDeleteResult} onSendToInterview={onSendToInterview} eligibility={eligibility} eligibilityUploads={eligibilityUploads} cohorts={cohorts} onAddCohort={onAddCohort} onUpdateCohort={onUpdateCohort} onDeleteCohort={onDeleteCohort} onSetUploadCohort={onSetUploadCohort} onSetStudentsCohort={onSetStudentsCohort} onImportEligibility={onImportEligibility} onDeleteEligibility={onDeleteEligibility} onDeleteEligibilityUploadPart={onDeleteEligibilityUploadPart} onRestoreEligibilityUploadPart={onRestoreEligibilityUploadPart} onPurgeEligibilityUploadParts={onPurgeEligibilityUploadParts} resultsFiles={resultsFiles} onUploadResultsFile={onUploadResultsFile} onUpdateResultsFile={onUpdateResultsFile} onDeleteResultsFile={onDeleteResultsFile} onRestoreResultsFile={onRestoreResultsFile} onPurgeResultsFile={onPurgeResultsFile} role={role} />}
          {page === "interviews" && <InterviewsPage role={role} eligibility={eligibility} cohorts={cohorts} />}
          {page === "expenses" && <ExpensesPage exams={exams} expenses={expenses} onSaveExpense={onSaveExpense} onDeleteExpense={onDeleteExpense} role={role} />}
          {page === "team" && <TeamRolesPage rolesList={rolesList} onSetRole={onSetRole} onRemoveRole={onRemoveRole} currentUserEmail={currentUser?.email} livePerms={livePerms} onUpdatePerm={onUpdatePerm} isSuperAdmin={role === "super_admin"} accessRequests={accessRequests} onApproveRequest={onApproveRequest} onRejectRequest={onRejectRequest} />}
        </div>
      </div>
    </div>
  );
}
