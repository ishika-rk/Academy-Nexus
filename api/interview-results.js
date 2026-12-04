/* global process */
import { adminDb } from "./_lib/firebaseAdmin.js";
import { createHash, timingSafeEqual } from "node:crypto";

// Called BY other teams to read Academy interview results. Read-only — never writes to Firestore.
// Each consuming team has its OWN API key, which only opens that team's templates (API_KEYS
// below), so one team can't read another team's results and one key can be rotated without
// touching the other. Adding a template = an entry in TEMPLATES + its slug on the right key.
//
// Auth: header  x-api-key: <that team's key>
//
// GET /api/interview-results?template=irp-l1[&candidateId=<Academy UID>][&email=<candidateEmail>][&limit=100][&cursor=<nextCursor>]
//
// Response:
// { "template": "irp-l1", "count": 2, "nextCursor": "<string>" | null, "results": [{ ... }] }
// Every status is returned (completed, scheduled, no_show, cancelled, ...) — clearanceStatus
// carries the raw status through for anything not completed, same as the IRP L1 table in the app.

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function round2(raw) {
  if (raw === "" || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

// Lookup values arrive however the caller's system holds them — often copied through a
// spreadsheet, which can add spaces or invisible characters (non-breaking/zero-width spaces,
// BOMs) anywhere in the string. Neither a UID nor an email can legitimately contain any of
// these, so all of them are stripped, not just the ends.
const INVISIBLE_OR_SPACE = /[\s\u00A0\u200B-\u200D\uFEFF]/g;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Stored candidateUid values are lowercase UUIDs (checked across every IRP L1 doc, 2026-10-22),
// so only the UUID part is kept and lowercased — same idea as normUid in src/App.jsx.
function cleanUid(v) {
  const raw = String(v).replace(INVISIBLE_OR_SPACE, "");
  const m = raw.match(UUID_RE);
  return m ? m[0].toLowerCase() : raw;
}

// Firestore matching is case-sensitive and stored emails aren't normalized, so both the value as
// sent and its lowercase form are tried. An email stored with different casing or stray spaces
// still won't match — that needs a normalized copy saved at sync time.
function emailVariants(v) {
  const raw = String(v).replace(INVISIBLE_OR_SPACE, "");
  return [...new Set([raw, raw.toLowerCase()])];
}

// Same rule as irpL1ClearanceStatus in src/App.jsx — keep the two in sync.
function irpL1ClearanceStatus(iv) {
  if (iv.status !== "completed") return iv.status || "";
  if (iv.finalVerdict === undefined || iv.finalVerdict === null || iv.finalVerdict === "") return "Completed";
  return Number(iv.finalVerdict) >= 3.5 ? "Cleared" : "Not Cleared";
}

// Same rule as irpGenAiVerdictBand in src/App.jsx — keep the two in sync. Banded on the 0-100
// Final Score whatever the status (as the app does), so a scored non-completed sitting still
// gets a band; Clearance Status below is what reflects the status.
function irpGenAiVerdictBand(finalScore) {
  if (finalScore === null) return "";
  if (finalScore >= 70) return "Strong Hire";
  if (finalScore >= 60) return "Medium Hire";
  if (finalScore >= 40) return "Low Hire";
  return "Rejected";
}

// Same rule as irpGenAiClearanceStatus in src/App.jsx — keep the two in sync.
function irpGenAiClearanceStatus(iv, band) {
  if (iv.status !== "completed") return iv.status || "";
  if (band === "Strong Hire" || band === "Medium Hire") return "Cleared";
  if (band === "Low Hire" || band === "Rejected") return "Not Cleared";
  return "Completed";
}

// Same rule as sectionRemarks in src/App.jsx — keep the two in sync: domain_remarks if present,
// otherwise the section's one free-text "field_xxxxx" value.
function sectionRemarks(domain) {
  if (domain.domain_remarks) return domain.domain_remarks;
  const freeText = Object.entries(domain).find(([k, v]) => /^field_/.test(k) && typeof v === "string");
  return freeText ? freeText[1] : "";
}

// Display form of a raw Interview App status, same as formatStatusLabel/titleCaseKey in
// src/App.jsx — keep in sync: "partially_completed" -> "Partially Completed".
function titleCaseStatus(v) {
  return String(v || "").trim().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// Same as VERDICT_CUTOFFS in src/App.jsx — keep in sync. Separate entries even where the numbers
// match, so each template's rule can change on its own (same as the app).
const VERDICT_CUTOFFS = {
  SWE: [["Strong Hire", 75], ["Medium Hire", 60], ["Low Hire", 45]],
  BACKEND: [["Strong Hire", 75], ["Medium Hire", 60], ["Low Hire", 45]],
};
// Same as bandFromCutoffs in src/App.jsx — keep in sync. Below the last cutoff is "Reject".
function bandFromCutoffs(finalScore, bands) {
  if (finalScore === null) return "";
  const hit = bands.find(([, min]) => finalScore >= min);
  return hit ? hit[0] : "Reject";
}

// Same as lowHireClearedStatus in src/App.jsx (used by SWE Fundamentals and Backend Development) —
// keep in sync: Strong/Medium/Low Hire -> Cleared, Reject -> Not Cleared, anything else shows the
// Interview App's own status (as the app displays it).
function lowHireClearedStatus(iv, band) {
  if (iv.status === "completed") {
    if (band === "Strong Hire" || band === "Medium Hire" || band === "Low Hire") return "Cleared";
    if (band === "Reject") return "Not Cleared";
  }
  return titleCaseStatus(iv.status);
}

// Same as sweLevel in src/App.jsx — keep in sync. Blank if any of the six section ratings is missing.
function sweLevel(r) {
  const vals = [r.coreCsFundamentalsRating, r.sqlQueryTaskRating, r.oopConceptsRating,
    r.oopDesignTaskRating, r.softwareDesignCleanCodeRating, r.codeReviewExerciseRating];
  if (vals.some((v) => v === null)) return "";
  const [coreCs, sql, oopConcepts, oopDesign, swDesign, codeReview] = vals;
  if (coreCs >= 2.5 && sql >= 2.5 && oopConcepts >= 2.5 && oopDesign >= 2.5 && swDesign >= 2.5 && codeReview >= 2.5) return "L3";
  if (coreCs >= 2.5 && sql >= 2.5 && oopConcepts >= 2.5 && oopDesign >= 2.5) return "L2";
  if (coreCs >= 2.5 && sql >= 2.5) return "L1";
  return "Below L1";
}

// Same as backendLevel in src/App.jsx — keep in sync. Uses the six L1-L4 sections (not Project /
// API Deep-Dive or Communication); blank if any of them is missing.
function backendLevel(r) {
  const vals = [r.l1BackendFoundationsRating, r.l1CrudEndpointTaskRating, r.l2DatabaseAuthRating,
    r.l2DebugFixTaskRating, r.l3BackendAdvancedRating, r.l4ProductionBackendRating];
  if (vals.some((v) => v === null)) return "";
  const [foundations, crud, dbAuth, debugFix, advanced, production] = vals;
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5 && advanced >= 2.5 && production >= 2.5) return "L4";
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5 && advanced >= 2.5) return "L3";
  if (foundations >= 2.5 && crud >= 2.5 && dbAuth >= 2.5 && debugFix >= 2.5) return "L2";
  if (foundations >= 2.5 && crud >= 2.5) return "L1";
  return "Below L1";
}

// Same as _statusDataMismatch in src/App.jsx — keep in sync: feedback was submitted but the
// status isn't completed (partially completed is exempt), so the scores may belong to an earlier
// attempt. Verdict Band and Levels are left blank for such rows, as in the app.
function statusDataMismatch(iv) {
  return !!iv.feedbackSubmittedAt && iv.status !== "completed" && !/partial/i.test(iv.status || "");
}

// SWE Fundamentals section -> [domain key, remarks field id], same as SWE_DOMAIN_KEYS /
// SWE_REMARKS_FIELD_KEYS in src/App.jsx — keep in sync. Confirmed against real submissions.
const SWE_SECTIONS = [
  ["coreCsFundamentals", "l1_core_cs_fundamentals", "field_xgu0v"],
  ["sqlQueryTask", "l1_sql_query_task", "field_l8dsp"],
  ["oopConcepts", "l2_oop_concepts", "field_p1aqs"],
  ["oopDesignTask", "l2_oop_design_task", "domain_remarks_7seab"],
  ["softwareDesignCleanCode", "l3_software_design_clean_code", "domain_remarks_wz845"],
  ["codeReviewExercise", "l3_code_review_exercise", "domain_remarks"],
  ["communication", "communication", "domain_remarks"],
];

// Backend Development section -> [domain key, remarks field id], same as BACKEND_DOMAIN_KEYS /
// BACKEND_REMARKS_FIELD_KEYS in src/App.jsx — keep in sync. Confirmed against a real submission.
const BACKEND_SECTIONS = [
  ["projectApiDeepDive", "project_api_deep_dive", "field_xgu0v"],
  ["l1BackendFoundations", "l1_backend_foundations", "field_l8dsp"],
  ["l1CrudEndpointTask", "l1_crud_endpoint_task", "field_p1aqs"],
  ["l2DatabaseAuth", "l2_database_auth", "domain_remarks_7seab"],
  ["l2DebugFixTask", "l2_debug_fix_task", "domain_remarks_wz845"],
  ["l3BackendAdvanced", "l3_backend_advanced", "domain_remarks"],
  ["l4ProductionBackend", "l4_production_backend", "domain_remarks"],
  ["communication", "communication", "field_gckbh"],
];

// Builds a result for the Academy Competencies templates: every column of the app's table except
// Cohort, with the same values (see the "SWE:" / "BACKEND:" row builders in src/App.jsx).
function competencyResult(iv, { sections, overallRemarks, bands, level }) {
  const domains = iv.domains || {};
  const finalScore = round2(iv.finalVerdict === undefined || iv.finalVerdict === null || iv.finalVerdict === "" ? null : Number(iv.finalVerdict) * 20);
  const band = bandFromCutoffs(finalScore, bands);
  const mismatch = statusDataMismatch(iv);
  const r = {
    ...commonFields(iv),
    panelistName: iv.interviewerName || iv.interviewerEmail || "",
    recordingLink: iv.meetingRecordingUrl || "",
    transcriptLink: iv.transcriptUrl || "",
  };
  for (const [name, domainKey, remarksKey] of sections) {
    const domain = domains[domainKey] || {};
    r[`${name}Rating`] = round2(domain.domain_rating);
    r[`${name}Remarks`] = domain[remarksKey] || "";
  }
  r.overallRemarks = overallRemarks(domains) || iv.remarks || "";
  r.finalScore = finalScore;
  r.interviewIntegrityScore = round2(iv.integrityScore);
  r.verdictBand = mismatch ? "" : band;
  r.status = lowHireClearedStatus(iv, band);
  r.levels = mismatch ? "" : level(r);
  return r;
}

// Fields every template's result starts with.
function commonFields(iv) {
  return {
    // Our interviews/{id} doc id, which is the Interview Coordinator App's own interview id
    // (both sync paths key on it) — stable, so callers can tell a student's sittings apart.
    interviewId: iv.id,
    candidateId: (iv.candidateUid || "").trim() || iv.id,
    candidateName: (iv.candidateName || "").trim(),
    interviewDate: iv.scheduledDate || "",
    interviewStartTime: iv.scheduledTime || "",
  };
}

// Public slug -> where that template's results live and how each one is shaped. The slug is ours
// and stays fixed even if the Interview Coordinator App renames the template on their side (only
// `templateName` below would need updating).
const TEMPLATES = {
  "irp-l1": {
    collection: "interviews",
    templateName: "IRP L1 Human Interview",
    emailField: "candidateEmail",
    candidateIdField: "candidateUid",
    // Domain keys confirmed against a real IRP L1 submission, 2026-09-29 — see
    // fillIrpL1RubricColumns / IRP_L1_DOMAIN_KEY_OVERRIDES in src/App.jsx.
    toResult: (iv) => {
      const domains = iv.domains || {};
      return {
        ...commonFields(iv),
        part1Avg: round2(domains.take_home_assignment_drill_down?.domain_rating),
        part2Avg: round2(domains.frontend_conceptual_discussion?.domain_rating),
        part3Avg: round2(domains.react_live_coding?.domain_rating),
        communicationRating: round2(domains.communication_skills?.domain_rating),
        finalScore: round2(iv.finalVerdict),
        clearanceStatus: irpL1ClearanceStatus(iv),
      };
    },
  },
  "irp-gen-ai": {
    collection: "interviews",
    templateName: "IRP Gen AI",
    emailField: "candidateEmail",
    candidateIdField: "candidateUid",
    // templateName and domain keys confirmed against two real synced docs (one completed, one
    // partially completed), 2026-10-28. Each section carries domain_rating (0-5) and
    // domain_remarks; finalVerdict is out of 5 and shown out of 100, same as the app.
    toResult: (iv) => {
      const domains = iv.domains || {};
      const section = (key) => domains[key] || {};
      const finalScore = round2(iv.finalVerdict === undefined || iv.finalVerdict === null || iv.finalVerdict === "" ? null : Number(iv.finalVerdict) * 20);
      const verdictBand = irpGenAiVerdictBand(finalScore);
      return {
        ...commonFields(iv),
        projectRating: round2(section("project_discussion_live_modification").domain_rating),
        projectRemarks: sectionRemarks(section("project_discussion_live_modification")),
        conceptRating: round2(section("concept_section").domain_rating),
        conceptRemarks: sectionRemarks(section("concept_section")),
        dsaRating: round2(section("basic_dsa").domain_rating),
        dsaRemarks: sectionRemarks(section("basic_dsa")),
        communicationRating: round2(section("communication").domain_rating),
        communicationRemarks: sectionRemarks(section("communication")),
        finalScore,
        verdictBand,
        clearanceStatus: irpGenAiClearanceStatus(iv, verdictBand),
      };
    },
  },
  "software-engineering-fundamentals": {
    collection: "interviews",
    templateName: "Software Engineering Fundamentals",
    emailField: "candidateEmail",
    candidateIdField: "candidateUid",
    toResult: (iv) => competencyResult(iv, {
      sections: SWE_SECTIONS,
      overallRemarks: (d) => d.overall_remarks?.field_gckbh,
      bands: VERDICT_CUTOFFS.SWE,
      level: sweLevel,
    }),
  },
  "backend-development": {
    collection: "interviews",
    templateName: "Backend Development",
    emailField: "candidateEmail",
    candidateIdField: "candidateUid",
    toResult: (iv) => competencyResult(iv, {
      sections: BACKEND_SECTIONS,
      overallRemarks: (d) => d.overall_remarks?.domain_remarks,
      bands: VERDICT_CUTOFFS.BACKEND,
      level: backendLevel,
    }),
  },
};

// Which templates each team's key opens. A key whose env var isn't set is simply inactive.
const API_KEYS = [
  { envVar: "STUDENT_PORTAL_API_KEY", templates: ["irp-l1", "irp-gen-ai"] },
  { envVar: "ACADEMY_INTERVIEWS_API_KEY", templates: ["software-engineering-fundamentals", "backend-development"] },
];

const sha256 = (v) => createHash("sha256").update(String(v)).digest();

// Returns the API_KEYS entry the x-api-key header matches, or null. Compared as fixed-length
// hashes in constant time so response timing doesn't leak how much of a key was right.
function keyForRequest(req) {
  const provided = req.headers["x-api-key"];
  if (!provided) return null;
  const providedHash = sha256(provided);
  return API_KEYS.find(({ envVar }) => process.env[envVar] && timingSafeEqual(sha256(process.env[envVar]), providedHash)) || null;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key");

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const key = keyForRequest(req);
  if (!key) return res.status(401).json({ error: "Invalid or missing x-api-key header" });

  // A template belonging to another team's key gets the same answer as one that doesn't exist,
  // and only this key's own templates are listed, so no team learns what the others can read.
  const { template, candidateId, email, cursor } = req.query || {};
  const def = key.templates.includes(template) && Object.hasOwn(TEMPLATES, template) ? TEMPLATES[template] : null;
  if (!def) {
    return res.status(400).json({
      error: `Unknown or missing template. Valid values: ${key.templates.join(", ")}`,
    });
  }

  const limit = req.query?.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_LIMIT}` });
  }

  try {
    let queryRef = adminDb.collection(def.collection).where("templateName", "==", def.templateName);
    if (candidateId) queryRef = queryRef.where(def.candidateIdField, "==", cleanUid(candidateId));
    if (email) queryRef = queryRef.where(def.emailField, "in", emailVariants(email));
    // Ordered by doc id so the cursor (the last doc id of the previous page) is stable no matter
    // how often a result's fields get updated between page requests.
    queryRef = queryRef.orderBy("__name__").limit(limit + 1);
    if (cursor) queryRef = queryRef.startAfter(String(cursor));

    const snap = await queryRef.get();
    const docs = snap.docs.slice(0, limit);
    const results = docs.map((d) => def.toResult({ ...d.data(), id: d.id }));

    return res.status(200).json({
      template,
      count: results.length,
      nextCursor: snap.docs.length > limit ? docs[docs.length - 1].id : null,
      results,
    });
  } catch (err) {
    console.error("interview-results error:", err);
    return res.status(500).json({ error: "Failed to fetch interview results" });
  }
}
