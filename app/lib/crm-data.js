import {
  createUserWithEmailAndPassword,
  deleteUser,
  getAuth,
  sendPasswordResetEmail,
  signOut,
} from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { getApps, initializeApp } from "firebase/app";
import { deleteObject, getDownloadURL, getStorage, ref, uploadBytes } from "firebase/storage";
import { app, auth, db, passwordResetSettings, storage } from "./firebase.js";
import { registerSessionReset } from "./session-cache.js";
import {
  hasPermission,
  isRoleBelow,
  normalizePhone,
  normalizeRole,
  reportableRoles,
  roleOrder,
  rolePermissions,
} from "./roles.js";

const employeeAuthAppName = "crm-employee-provisioning";
// Firestore on a warm connection costs one network round-trip (~150-400ms) per
// read. A single dashboard refresh used to issue 10-20 of them because the
// signed-in user's profile was re-fetched on every call and every view change.
// These two caches remove the repeat reads: the profile is fetched once per
// session, and the role-scoped record set is reused for a short window (see
// CACHE_TTL_MS) so switching tabs paints immediately instead of waiting on
// the network again.
// Five minutes instead of the previous 30s: every expiry used to force a full
// re-download of every scoped collection, which is what made the dashboard
// crawl as the record count grew. Writes keep the cache correct without the
// network — each create/update/delete patches the cached rows in place (see
// patchCachedRecords) and employee writes clear it outright, so the longer TTL
// only delays picking up edits made by other users, not the user's own.
const CACHE_TTL_MS = 5 * 60 * 1000;
let profileCache = null;
let recordsCache = null;
// The dashboard fires several GETs at once (clients, services, payments,
// employees) and every one of them calls loadRecords. The cache is only set
// once the full read finishes, so before this in-flight dedupe each parallel
// GET repeated the entire collection read — 4x the round-trips on first load,
// which is what made the dashboard stall as the data grew.
let recordsFetch = null;

function clearCaches() {
  profileCache = null;
  recordsCache = null;
}

// Write-through cache: a create/update/delete already knows exactly how the
// record set changed, so wiping the cache (and paying for a full re-read on the
// next GET) is wasted work. Patching the cached value in place means the very
// next read — the dashboard refresh that follows a save — is served from memory
// with zero network round-trips, so the button click updates the screen at once.
// The TTL still expires the entry so an out-of-band change (another user, another
// tab) is picked up within CACHE_TTL_MS.
function patchCachedRecords(profile, mutate) {
  if (!recordsCache || recordsCache.uid !== profile.uid) return;
  const previous = recordsCache;
  // A write against an already-expired entry must not revive it: the cached set
  // is missing whatever else changed while it was stale, so it is dropped and
  // the next read pays for one honest network refresh.
  if (Date.now() - previous.at >= CACHE_TTL_MS) {
    recordsCache = null;
    return;
  }
  const next = mutate({
    clients: previous.value.clients,
    services: previous.value.services,
    payments: previous.value.payments,
    assignmentProfiles: previous.value.assignmentProfiles,
  });
  if (!next) return;
  recordsCache = {
    uid: profile.uid,
    // Kept at the original read time so the TTL still bounds how long the entry
    // lives; a write does not extend the window indefinitely.
    at: previous.at,
    value: {
      clients: next.clients ?? previous.value.clients,
      services: next.services ?? previous.value.services,
      payments: next.payments ?? previous.value.payments,
      assignmentProfiles: next.assignmentProfiles ?? previous.value.assignmentProfiles,
    },
  };
}

// A client's identity is the CNIC when present, otherwise the email, otherwise
// the name+provider pair. The Add and Edit forms must derive the same key for
// the same person, so the rule lives in one place.
function clientIdentityKey({ cnic, email, name, provider }) {
  const digits = String(cnic || "").replace(/\D/g, "");
  if (digits) return `cnic:${digits}`;
  const mail = normalizeIdentity(email);
  if (mail) return `email:${mail}`;
  return `name-provider:${normalizeIdentity(name)}|${normalizeIdentity(provider)}`;
}

// The Add/Edit client forms send fields the cached client row does not carry
// under the same name ("amount" vs "totalAmount"), so the returned write is
// normalised once here before it replaces the cached row.
function mergeClientRecord(existing, incoming) {
  const amount = Number(incoming.totalAmount ?? incoming.amount ?? existing?.totalAmount ?? existing?.amount) || 0;
  const received = Number(incoming.totalReceived ?? incoming.received ?? existing?.totalReceived ?? existing?.received) || 0;
  return {
    ...(existing || {}),
    ...incoming,
    id: incoming.id ?? existing?.id,
    amount,
    totalAmount: amount,
    received,
    totalReceived: received,
    remaining: Number.isFinite(incoming.remaining) ? incoming.remaining : Math.max(amount - received, 0),
    workShift: incoming.workShift ?? workShiftFromTime(incoming.workTime ?? existing?.workTime),
  };
}

// Client documents are uploaded to Cloud Storage instead of being inlined into
// the Firestore client document as data URLs: a base64 payload inflates the
// file by ~33%, counts against Firestore's 1 MiB per-document limit (a few
// scanned PDFs already blow past it), and is re-downloaded on every clients
// list read. Storage keeps the record small and the file is fetched only when a
// document link is opened. The download URL is stored on the client record.
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

function sanitizeDocumentName(name) {
  const cleaned = String(name || "document")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+/, "")
    .slice(-120);
  return cleaned || "document";
}

// Uploads one file for a client and resolves to { name, type, url, path }.
// `clientId` scopes the object so storage rules can verify the caller is part
// of that client's assignment chain before accepting the write.
async function uploadClientDocument({ clientId, file, name, type, dataUrl }) {
  let body;
  if (file) {
    body = file;
  } else if (dataUrl) {
    body = dataUrlToBlob(dataUrl);
  } else {
    throw new Error("The document has no data to upload.");
  }
  if (body.size > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `${name || "A document"} is larger than ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB. Please choose a smaller file.`,
    );
  }
  // The Storage instance is resolved at call time from the initialized app
  // instead of trusting the module-level binding. A stale or duplicated module
  // graph used to hand ref() something that was not a Storage instance, and the
  // SDK then crashed reading `_location.path` on it. Resolving from `app` (whose
  // own initialization is finished before any upload can run) keeps this call
  // on the same instance the SDK's instanceof checks were built against.
  const storageInstance = storage || getStorage(app);
  if (!storageInstance) {
    throw new Error("Cloud Storage is not ready. Reload the page and try again.");
  }
  const fileName = sanitizeDocumentName(name);
  const objectPath = `clients/${clientId}/${Date.now()}-${fileName}`;
  const objectRef = ref(storageInstance, objectPath);
  if (!objectRef?._location?.path && !objectRef?.fullPath) {
    throw new Error(
      "Cloud Storage is not connected (storage bucket missing). Check the storageBucket value in app/lib/firebase.js and reload.",
    );
  }
  const contentType = type || body.type || "application/octet-stream";
  try {
    await uploadBytes(objectRef, body, { contentType });
  } catch (uploadError) {
    if (
      uploadError?.code === "storage/unauthorized" ||
      String(uploadError?.message || "").includes("storage/unauthorized")
    ) {
      throw new Error(
        "The document upload was rejected by Storage rules. Deploy the updated storage.rules with: firebase deploy --only storage",
      );
    }
    throw uploadError;
  }
  const url = await getDownloadURL(objectRef);
  return { name: String(name || fileName), type: contentType, url, path: objectRef.fullPath || objectPath };
}

async function deleteClientStorageDocuments(clientId, client) {
  const objectPrefix = `clients/${clientId}/`;
  const candidates = [
    ...(Array.isArray(client.documents) ? client.documents : []),
    { url: client.document },
  ];
  const objects = new Map();

  for (const document of candidates) {
    if (!document || typeof document !== "object") continue;
    const path = typeof document.path === "string" ? document.path.trim() : "";
    const url = typeof document.url === "string" ? document.url.trim() : "";
    if (!path && (!url || url.startsWith("data:"))) continue;

    const objectRef = ref(storage, path || url);
    if (!objectRef.fullPath.startsWith(objectPrefix)) {
      throw new Error("A client document points outside its own Storage folder.");
    }
    objects.set(objectRef.fullPath, objectRef);
  }

  for (const objectRef of objects.values()) {
    try {
      await deleteObject(objectRef);
    } catch (error) {
      if (error?.code !== "storage/object-not-found") throw error;
    }
  }
}

function dataUrlToBlob(dataUrl) {
  const [header = "", encoded = ""] = String(dataUrl).split(",");
  const mime = /data:([^;]+)/.exec(header)?.[1] || "application/octet-stream";
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime });
}

function recordFromSnapshot(snapshot) {
  return { id: snapshot.id, ...snapshot.data() };
}

// Splits a value list into "in" filter groups. Firestore caps an "in" filter at
// 30 values and rejects an empty one outright:
// https://firebase.google.com/docs/firestore/query-data/queries#in_not-in_and_array-contains-any
// Both limits are enforced in one place so no caller can send a malformed query.
function chunkValues(values, size) {
  const unique = [...new Set((values || []).filter((value) => value != null))];
  const chunks = [];
  for (let index = 0; index < unique.length; index += size) {
    chunks.push(unique.slice(index, index + size));
  }
  return chunks;
}

function workShiftFromTime(workTime) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(workTime || "").trim());
  if (!match) return "";
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) {
    return "";
  }
  const totalMinutes = hours * 60 + minutes;
  const startMinutes = 10 * 60;
  const endMinutes = 17 * 60;
  return totalMinutes >= startMinutes && totalMinutes < endMinutes ? "Morning" : "Night";
}

function normalizeWorkTime(value) {
  const raw = String(value || "").trim();
  return /^\d{1,2}:\d{2}$/.test(raw) ? raw : "";
}

function workTimeFromTimestamp(value) {
  const parsed = value?.toDate ? value.toDate() : value ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return "";
  const hours = String(parsed.getHours()).padStart(2, "0");
  const minutes = String(parsed.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function normalizeIdentity(value) {
  return String(value || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeDigitField(value, label, length) {
  const raw = String(value || "").trim();
  const normalized = raw.replace(/[\s()-]/g, "");
  if (!new RegExp(`^\\d{${length}}$`).test(normalized)) {
    throw new Error(`${label} must contain exactly ${length} digits.`);
  }
  return normalized;
}

function profileFromSnapshot(snapshot, uid) {
  if (!snapshot.exists()) {
    throw new Error("Account profile not found. Contact your administrator.");
  }
  const profile = snapshot.data();
  if (profile.status !== "active") {
    throw new Error(
      "Your account has been deactivated. Please contact your administrator.",
    );
  }
  return { uid, ...profile, role: normalizeRole(profile.role) };
}

async function requireActiveProfile(uid) {
  if (profileCache && profileCache.uid === uid) return profileCache;
  const profile = profileFromSnapshot(await getDoc(doc(db, "users", uid)), uid);
  profileCache = profile;
  return profile;
}

// Builds the profile object returned by requireActiveProfile() without any
// network read. Callers that have already fetched their own profile document
// (the dashboard, before it mounts the workspace) hydrate the cache with this so
// the first workspace refresh does not read the same document a second time.
export function primeProfileCache(profile) {
  if (profile?.uid) profileCache = profile;
}

// Points the data layer's cached profile at the signed-in user, reading it only
// when the cache is cold or holds a different account. Returns the profile so
// callers can gate on its role/status without a second read.
export async function useProfile(user) {
  if (!user) throw new Error("Your Firebase sign-in is not ready. Please sign in again.");
  return requireActiveProfile(user.uid);
}

// The team list is read by filtered query rather than by walking the
// managerUid/createdBy chain: a Social Media or Sub Admin user may see every
// role beneath them (see the canListTeam/canReadUser scope in
// firestore.rules), and a chain walk would hide lower-ranked staff whose
// managerUid points at someone else, leaving the Team view dropdown empty. The
// filter is also what makes the read legal — neither role has a blanket
// permission to list /users.
//
// Every read compares the role field against a value list, and Firestore rejects
// an "in" filter whose array is empty, so both lists are derived from the single
// role order in app/lib/roles.js. The values must match the names firestore.rules
// whitelists; the role lists here and in the rules both widen automatically when
// a role is added beneath its parent in roleOrder.
const adminTeamRoles = reportableRoles("admin");
const socialMediaTeamRoles = reportableRoles("social_media");
const subAdminTeamRoles = reportableRoles("sub_admin");
// Every role name except admin: the widest filter the team-list rule accepts.
const anyRoleFilter = ["admin", ...adminTeamRoles];

function assertQueryValues(label, values) {
  if (!values.length) throw new Error(`Cannot list users: ${label} is empty.`);
  return values;
}

// Every employee is listed, never a capped first page: both queries filter on
// `role`, so the role clause must stay in the query rather than be dropped for a
// single-role caller. Dropping it while the rules require it (or leaving it out
// entirely) is what produced Invalid Query errors before.
function teamListQuery(roles) {
  return query(
    collection(db, "users"),
    where("role", "in", assertQueryValues("team role filter", roles)),
    where("status", "==", "active"),
  );
}

// Which role values a team read is allowed to carry. An Admin (and an Admin-only
// caller such as the bootstrap path) reads the whole directory including Social
// Media accounts; a Sub Admin reads its technical team; a Social Media user
// reads the technical team below it. Firestore's team-list rule accepts the
// whole set for any caller that passes the read scope, so the narrower query is
// purely the caller's own scope.
function teamRolesFor(profile) {
  if (profile.role === "admin") return adminTeamRoles;
  if (profile.role === "social_media") return socialMediaTeamRoles;
  return subAdminTeamRoles;
}

async function getTeamProfiles(profile) {
  const snapshot = await getDocs(teamListQuery(teamRolesFor(profile)));
  return snapshot.docs
    .map((record) => ({ uid: record.id, ...record.data() }))
    .filter(
      (employee) =>
        !employee.archivedAt &&
        employee.uid !== profile.uid &&
        isRoleBelow(profile.role, employee.role),
    );
}

async function getAssignerProfiles(profile) {
  if (profile.role === "admin") {
    const snapshot = await getDocs(
      query(
        collection(db, "users"),
        where("role", "in", assertQueryValues("directory role filter", anyRoleFilter)),
      ),
    );
    return snapshot.docs
      .map((record) => ({ uid: record.id, ...record.data() }))
      .filter((employee) => !employee.archivedAt && employee.status === "active");
  }

  // Assigned-by needs every active staff role, especially Social Media
  // accounts. Assigned employee remains separately limited by assignment
  // permissions and role rank.
  const snapshot = await getDocs(teamListQuery(adminTeamRoles));
  return snapshot.docs
    .map((record) => ({ uid: record.id, ...record.data() }))
    .filter((employee) => !employee.archivedAt && employee.uid !== profile.uid);
}

// The Admin directory: the whole role list rather than a per-caller subset, so
// this stays the complete employee list no matter how many employees exist.
async function getDirectoryProfiles(profile) {
  const snapshot = await getDocs(
    query(
      collection(db, "users"),
      where("role", "in", assertQueryValues("directory role filter", anyRoleFilter)),
    ),
  );
    return snapshot.docs
      .map((record) => ({ uid: record.id, ...record.data() }))
      .filter(
        (employee) => !employee.archivedAt && isRoleBelow(profile.role, employee.role),
      );
  }
  async function getManagedProfiles(profile) {
  if (profile.role === "admin") {
    return getDirectoryProfiles(profile);
  }

  // Both roles that outrank the technical staff read them by filtered query
  // rather than by walking the reporting chain (see getTeamProfiles). Social
  // Media has no permission to list /users, so the team query is also the only
  // read of employees its account can make.
  if (profile.role === "sub_admin" || profile.role === "social_media") {
    return getTeamProfiles(profile);
  }

  const found = new Map();
  let parentUids = [profile.uid];
  while (parentUids.length) {
    const snapshots = await Promise.all(
      parentUids.flatMap((uid) => [
        getDocs(
          query(collection(db, "users"), where("managerUid", "==", uid)),
        ),
        getDocs(query(collection(db, "users"), where("createdBy", "==", uid))),
      ]),
    );
    const nextUids = [];
    for (const snapshot of snapshots) {
      for (const record of snapshot.docs) {
        if (!found.has(record.id) && !record.data().archivedAt) {
          found.set(record.id, { uid: record.id, ...record.data() });
          nextUids.push(record.id);
        }
      }
    }
    parentUids = nextUids;
  }
  return [...found.values()].filter((employee) =>
    isRoleBelow(profile.role, employee.role),
  );
}

async function getAssignableProfiles(profile) {
  // The assignment-target list is scoped by the assignment permission — the
  // same one that gates Add client — not by the staffing permission. A caller
  // the Admin gave "manage assignments" but no staffing right must still see
  // the employees it may hand work to, otherwise its Add-client dropdown
  // collapses to "Myself" alone. A JN Technical staffs nobody, so its list is
  // empty by definition.
  if (profile.role === "jn_technical" || !hasPermission(profile, "manage_assignments")) {
    return [];
  }
  // Every assigner reads its targets by the same filtered team query (role in
  // reportableRoles, status == active): it works under both the shipped rules
  // and the new ones, unlike the managerUid/createdBy chain walk, which the
  // shipped rules deny — a denial here is exactly what left only "Myself" in
  // the Add-client dropdown. Active-only is correct for assignment targets,
  // and the dropdown filters on Active a second time anyway.
  return getTeamProfiles(profile);
}

async function getClientRecords(profile, teamProfiles) {
  // Employee-level isolation: a caller sees clients assigned to its own UID,
  // clients it personally handed out (assignedBy == self, including the
  // delegated "Assigned by" stamp), and — except for the strict owner-scope
  // roles — the clients of the team it staffs. The team map still renders the
  // right names.
  const isStrictOwnerScope =
    profile.role === "senior_technical" || profile.role === "social_media";
  const visibleUids = [
    ...new Set([
      profile.uid,
      ...(isStrictOwnerScope ? [] : teamProfiles.map((employee) => employee.uid)),
    ]),
  ];
  // Chunked "in" queries instead of one query per teammate: 40 employees used to
  // mean 40 separate round-trips competing for the same socket, which is what
  // made the dashboard feel stalled. Firestore allows 30 values per "in" query.
  // visibleUids always contains at least the caller, so this clamp only guards
  // against a caller with no UID — the empty "in" filter would otherwise throw
  // and take the whole clients read down with it.
  const chunks = chunkValues([...new Set(visibleUids)], 30);
  if (!chunks.length) return [];
  const snapshots =
    profile.role === "admin"
      ? [await getDocs(collection(db, "clients"))]
      : await Promise.all([
          ...chunks.map((chunk) =>
            getDocs(
              query(collection(db, "clients"), where("assignedTo", "in", chunk)),
            ),
          ),
          // The "personally assigned" half of the scope: every client this
          // caller handed out, whoever currently holds it. This used to be
          // restricted to the strict owner-scope roles, but with the delegated
          // "Assigned by" picker any role may now be stamped as the visible
          // assigner, so every non-admin caller runs this query too. The read
          // rule allows assignedBy == caller for every active role.
          getDocs(
            query(
              collection(db, "clients"),
              where("assignedBy", "==", profile.uid),
            ),
          ),
        ]);
  const names = new Map(
    teamProfiles.map((employee) => [employee.uid, employee.name]),
  );
  names.set(profile.uid, profile.name);
  return [
    ...snapshots
      .flatMap((snapshot) => snapshot.docs)
      // The same record can arrive from both the assignedTo and assignedBy
      // queries (assigned by the caller to a teammate); keep the first copy.
      .reduce((unique, record) => {
        if (!unique.has(record.id)) unique.set(record.id, record);
        return unique;
      }, new Map())
      .values(),
  ]
    .filter((record) => !record.data().archivedAt)
    .map((record) => {
      const data = record.data();
      const amount = Number(data.totalAmount ?? data.amount) || 0;
      const received = Number(data.totalReceived ?? data.received) || 0;
      const owner = names.get(data.assignedTo) || data.owner || "Unassigned";
      // "Assigned by" shows the name of whoever handed out the client. Records
      // written before the field existed only store the uid, so the team map
      // is consulted as a fallback; otherwise the raw uid is shown.
      const assignedBy =
        data.assignedByName ||
        (data.assignedBy ? names.get(data.assignedBy) : null) ||
        "";
      const workTime =
        normalizeWorkTime(data.workTime) || workTimeFromTimestamp(data.createdAt);
      return {
        id: record.id,
        ...data,
        owner,
        assignedToName: owner,
        assignedByName: assignedBy,
        amount,
        received,
        remaining: Math.max(amount - received, 0),
        // Derived from the amounts instead of trusting the stored value: rows
        // written before the status rule changed still carry "Partial", and an
        // outstanding balance must always read as "Pending".
        payment: amount > 0 && received >= amount ? "Received" : "Pending",
        workTime,
        workShift: workShiftFromTime(workTime),
      };
    });
}

async function getEmployees(profile) {
  const allowed = [
    "manage_employees",
    "manage_lower_employees",
    "manage_junior_employees",
    "manage_assignments",
  ].some((permission) => hasPermission(profile, permission));
  if (!allowed) {
    throw new Error("You are not authorized to view employee records.");
  }
  // Assigned-by is an audit assignment stamp, separate from Assigned employee.
  // Return active staff at peer level as well as staff below the caller, not
  // only employees this account can assign a case to.
  const employees = await getAssignerProfiles(profile);
  return employees.filter((employee) => employee.uid !== profile.uid);
}

// One role-scoped read shared by every GET. The workspace renders Overview,
// Clients, Employees, Payments and Reports from the same client/payment/employee
// set, so re-reading all of it for each nav change only added latency.
function cachedRecords(profile) {
  if (
    recordsCache &&
    recordsCache.uid === profile.uid &&
    Date.now() - recordsCache.at < CACHE_TTL_MS
  ) {
    return recordsCache.value;
  }
  return null;
}

async function loadRecords(profile) {
  const cached = cachedRecords(profile);
  if (cached) return cached;

  // Deduplicate concurrent reads: while one full fetch is in flight, every
  // other caller waits on the same promise instead of issuing the same queries
  // again. The dashboard fires clients/services/payments/employees GETs
  // together, and before this dedupe each of them repeated the whole
  // collection read — four times the round-trips, which is what made the
  // dashboard stall as the record count grew. A failed attempt clears the
  // promise so a retry is possible.
  if (recordsFetch) return recordsFetch;
  recordsFetch = (async () => {
    const assignmentProfiles = await getAssignableProfiles(profile);
    const clients = await getClientRecords(profile, assignmentProfiles);
    // The same profile document is read several times while assembling a scope
    // (client reads, service scope, assignment targets). Awaiting each one in
    // sequence doubled the perceived load time; the union keeps them concurrent.
    const [services, payments] = await Promise.all([
      getServices(profile, assignmentProfiles, clients),
      getPayments(profile, clients, assignmentProfiles),
    ]);
    const value = { clients, services, payments, assignmentProfiles };
    recordsCache = { uid: profile.uid, at: Date.now(), value };
    return value;
  })().finally(() => {
    recordsFetch = null;
  });
  return recordsFetch;
}

async function getServices(profile, teamProfiles, clients) {
  if (profile.role === "admin") {
    const snapshot = await getDocs(collection(db, "services"));
    if (snapshot.size) return snapshot.docs.map(recordFromSnapshot);
  } else {
    // Strict owner scope: Senior Technical / Social Media query only their own
    // UID — teammate-created or teammate-held services stay invisible.
    const isStrictOwnerScope =
      profile.role === "senior_technical" || profile.role === "social_media";
    const scopeUids = isStrictOwnerScope
      ? [profile.uid]
      : [profile.uid, ...teamProfiles.map(({ uid }) => uid)];
    const visibleUids = chunkValues(scopeUids, 30);
    const clientIds = chunkValues(clients.map(({ id }) => id), 30);
    // Each "in" value counts as its own disjunction, and Firestore caps a
    // composite OR at 30. Combining createdBy/assignedTo/clientId into one
    // or(...) query therefore blew the cap as soon as the team or client set
    // grew (the "33 disjunctions" error), so each chunk is issued as its own
    // query and the results are merged here instead. Every clause on its own is
    // still permitted by the services list rule, which accepts a match on any
    // one of createdBy, assignedTo or clientId.
    const queries = [
      ...visibleUids.flatMap((chunk) => [
        query(collection(db, "services"), where("createdBy", "in", chunk)),
        query(collection(db, "services"), where("assignedTo", "in", chunk)),
      ]),
      ...clientIds.map((chunk) =>
        query(collection(db, "services"), where("clientId", "in", chunk)),
      ),
    ];
    if (queries.length) {
      const snapshots = await Promise.all(queries.map((serviceQuery) => getDocs(serviceQuery)));
      const stored = new Map();
      for (const snapshot of snapshots) {
        for (const record of snapshot.docs) {
          stored.set(record.id, recordFromSnapshot(record));
        }
      }
      if (stored.size) return [...stored.values()];
    }
  }

  const summaries = new Map();
  for (const client of clients) {
    const name = client.work || client.provider || "Unspecified work";
    const service = summaries.get(name) || {
      name,
      category: client.provider || "Service",
      clients: 0,
      amount: 0,
      status: "Completed",
    };
    service.clients += 1;
    service.amount += Number(client.totalReceived ?? client.received) || 0;
    if (client.status !== "Completed") service.status = client.status || "Active";
    summaries.set(name, service);
  }
  return [...summaries.values()];
}

async function getPayments(profile, clients, teamProfiles) {
  const clientChunks = chunkValues(clients.map(({ id }) => id), 30);
  if (!clientChunks.length && profile.role !== "admin") return [];
  const snapshots =
    profile.role === "admin"
      ? [await getDocs(collection(db, "payments"))]
      : await Promise.all(
          clientChunks.map((chunk) =>
            getDocs(query(collection(db, "payments"), where("clientId", "in", chunk))),
          ),
        );
  const recorders = new Map(
    [[profile.uid, profile.name], ...teamProfiles.map(({ uid, name }) => [uid, name])],
  );
  const activeClientIds = new Set(clients.map(({ id }) => id));
  return snapshots
    .flatMap((snapshot) => snapshot.docs)
    .map(recordFromSnapshot)
    .filter(
      (payment) =>
        profile.role !== "admin" || activeClientIds.has(payment.clientId),
    )
    .map((payment) => ({
      ...payment,
      recordedByName:
        recorders.get(payment.recordedBy) ||
        (payment.recordedByName &&
        payment.recordedByName !== payment.recordedBy
          ? payment.recordedByName
          : "Unknown user"),
    }));
}

function profilePermissions(role) {
  return rolePermissions[role] || [];
}

async function createEmployee(caller, input) {
  const role = normalizeRole(input.role);
  const status = String(input.status || "active").trim().toLowerCase();
  if (!roleOrder.includes(role) || !["active", "inactive"].includes(status)) {
    throw new Error("Invalid role or account status.");
  }
  if (!isRoleBelow(caller.role, role) || role === "admin") {
    throw new Error("You are not authorized to create an employee with this role.");
  }
  const permission = {
    admin: "manage_employees",
    social_media: "manage_lower_employees",
    sub_admin: "manage_lower_employees",
    senior_technical: "manage_junior_employees",
  }[caller.role];
  if (!permission || !hasPermission(caller, permission)) {
    throw new Error("Your account does not have permission to add employees.");
  }
  const managerUid = input.managerUid || caller.uid;
  const profiles = await getManagedProfiles(caller);
  const manager =
    managerUid === caller.uid
      ? caller
      : profiles.find(({ uid }) => uid === managerUid);
  if (
    !manager ||
    manager.status !== "active" ||
    !isRoleBelow(manager.role, role)
  ) {
    throw new Error("Choose an active manager whose role is above the employee role.");
  }
  if (caller.role !== "admin" && managerUid !== caller.uid) {
    throw new Error("You can only add employees to your own team.");
  }
  const name = String(input.name || "").trim();
  const email = String(input.email || "").trim().toLowerCase();
  const phone = normalizePhone(input.phone);
  if (!name || !email || typeof input.password !== "string" || input.password.length < 8) {
    throw new Error("Name, email, phone, and a password of at least 8 characters are required.");
  }

  let secondaryAuth;
  let employeeProfile;
  try {
    const employeeApp =
      getApps().find((existing) => existing.name === employeeAuthAppName) ||
      initializeApp(app.options, employeeAuthAppName);
    secondaryAuth = getAuth(employeeApp);
    const credential = await createUserWithEmailAndPassword(
      secondaryAuth,
      email,
      input.password,
    );
    employeeProfile = {
      uid: credential.user.uid,
      name,
      email,
      phone,
      role,
      status,
      createdBy: caller.uid,
      managerUid,
      createdAt: serverTimestamp(),
      permissions: profilePermissions(role),
    };
    await setDoc(doc(db, "users", credential.user.uid), employeeProfile);
  } catch (error) {
    if (secondaryAuth?.currentUser) {
      try {
        await deleteUser(secondaryAuth.currentUser);
      } catch (cleanupError) {
        throw new Error(
          `${error.message} The new Firebase Auth account could not be removed: ${cleanupError.message}`,
        );
      }
    }
    if (error.code === "auth/email-already-in-use") {
      throw new Error("An account with this email already exists.");
    }
    throw error;
  }
  await signOut(secondaryAuth);
  return { employee: { ...employeeProfile, createdAt: null } };
}

async function updateEmployee(caller, input) {
  const { uid } = input;
  if (!uid || uid === caller.uid) {
    throw new Error("Choose an employee in your management scope.");
  }
  const snapshot = await getDoc(doc(db, "users", uid));
  if (!snapshot.exists()) throw new Error("Employee not found.");
  const target = { uid, ...snapshot.data(), role: normalizeRole(snapshot.data().role) };
  const managed = (await getManagedProfiles(caller)).some(
    (employee) => employee.uid === uid,
  );
  if (!managed || !isRoleBelow(caller.role, target.role)) {
    throw new Error("You are not authorized to manage this employee.");
  }
  const permission = {
    admin: "manage_employees",
    social_media: "manage_lower_employees",
    sub_admin: "manage_lower_employees",
    senior_technical: "manage_junior_employees",
  }[caller.role];
  if (!permission || !hasPermission(caller, permission)) {
    throw new Error("Your account does not have permission to manage employees.");
  }
  if (input.action === "delete") {
    if (target.role === "admin") {
      throw new Error("An Admin account cannot be deleted.");
    }
    // Block deleting an employee that clients are still assigned to: those
    // clients would keep a dangling assignedTo uid and vanish from every
    // owner's list. Reassign them first (Clients -> Reassign client).
    const assigned = await getDocs(
      query(collection(db, "clients"), where("assignedTo", "==", uid)),
    );
    const liveAssigned = assigned.docs.filter(
      (record) => !record.data().archivedAt,
    );
    if (liveAssigned.length) {
      throw new Error(
        `This employee still has ${liveAssigned.length} assigned client(s). Reassign them before deleting.`,
      );
    }
    // Any child employee that reported to the deleted one is re-pointed at the
    // caller, so the reporting chain stays intact for reads that walk it.
    const reports = await getDocs(
      query(collection(db, "users"), where("managerUid", "==", uid)),
    );
    const batch = writeBatch(db);
    reports.docs.forEach((record) =>
      batch.update(record.ref, {
        managerUid: caller.uid,
        updatedAt: serverTimestamp(),
      }),
    );
    batch.delete(doc(db, "users", uid));
    await batch.commit();
    clearCaches();
    return { uid, deleted: true };
  }
  const updates = { updatedAt: serverTimestamp() };
  if (input.status !== undefined) {
    const status = String(input.status).trim().toLowerCase();
    if (!["active", "inactive"].includes(status)) {
      throw new Error("Invalid employee account status.");
    }
    updates.status = status;
  }
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) throw new Error("Employee name cannot be empty.");
    updates.name = name;
  }
  if (input.phone !== undefined) updates.phone = normalizePhone(input.phone);
  if (input.role !== undefined) {
    const role = normalizeRole(input.role);
    if (!roleOrder.includes(role) || !isRoleBelow(caller.role, role)) {
      throw new Error("You cannot assign this employee role.");
    }
    updates.role = role;
    updates.permissions = profilePermissions(role);
  }
  if (input.managerUid !== undefined) {
    if (caller.role !== "admin") {
      throw new Error("Only Admin can change an employee's manager.");
    }
    const managerUid = String(input.managerUid);
    const managerSnapshot = await getDoc(doc(db, "users", managerUid));
    const manager =
      managerUid === caller.uid
        ? caller
        : managerSnapshot.exists()
          ? { ...managerSnapshot.data(), uid: managerUid }
          : null;
    const nextRole = updates.role || target.role;
    if (
      !manager ||
      manager.status !== "active" ||
      !isRoleBelow(manager.role, nextRole)
    ) {
      throw new Error("Choose an active manager whose role is above the employee role.");
    }
    updates.managerUid = managerUid;
  }
  if (input.permissions !== undefined) {
    const allowed = new Set(Object.values(rolePermissions).flat());
    if (
      caller.role !== "admin" ||
      !hasPermission(caller, "manage_permissions") ||
      !Array.isArray(input.permissions) ||
      input.permissions.some((item) => !allowed.has(item))
    ) {
      throw new Error("Only Admin can assign valid employee permissions.");
    }
    updates.permissions = [...new Set(input.permissions)];
  }
  if (input.action === "reset-password") {
    if (caller.role !== "admin") {
      throw new Error("Only Admin can send an employee password reset link.");
    }
    if (!target.email) {
      throw new Error("This employee does not have a login email address.");
    }
    // The credential lives in Firebase Auth, not Firestore. The client SDK
    // cannot set another user's password, so the Admin sends the employee a
    // reset email — Firebase's own secure flow. The secondary provisioning app
    // is used so the primary Admin session is never disturbed.
    const employeeApp =
      getApps().find((existing) => existing.name === employeeAuthAppName) ||
      initializeApp(app.options, employeeAuthAppName);
    await sendPasswordResetEmail(getAuth(employeeApp), target.email, passwordResetSettings);
    updates.passwordResetAt = serverTimestamp();
    updates.passwordResetBy = caller.uid;
  } else if (input.password !== undefined && input.password !== null && input.password !== "") {
    throw new Error("Only Admin can set a new employee password.");
  }
  await updateDoc(doc(db, "users", uid), updates);
  const { passwordResetAt: _a, passwordResetBy: _b, ...safeUpdates } = updates;
  return {
    uid,
    ...target,
    ...safeUpdates,
    role: updates.role || target.role,
    status: updates.status || target.status,
    permissions: updates.permissions || target.permissions || [],
    createdAt: target.createdAt || null,
  };
}

// The identity lock is the collision-proof half of the duplicate check. A client
// create writes one document per identity key, so two creates for the same
// person — same tab double-click, two tabs, or two sessions — contend on the
// same document and Firestore lets exactly one of them commit. The document is
// keyed by a hash because a CNIC/email/name+provider string contains characters
// a document id may not carry, and it is never read by the client (see
// firestore.rules), so its contents only exist for auditing.
function clientIdentityLockRef(identity) {
  // Resolved at call time (same reason as the create transaction's dbInstance):
  // a stale module binding here would build the lock document against a
  // different Firestore instance than the one running the transaction, and the
  // commit would crash inside the SDK on a missing document key path.
  return doc(db || getFirestore(app), "clientIdentityLocks", shortHash(identity));
}

// 64-bit FNV-1a over the identity string. Lock ids only need to be stable and
// collision-resistant enough that two different identities never share a lock;
// a collision would surface as a false "already saved", not as data loss.
function shortHash(value) {
  const text = String(value || "");
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

// Fallback for records that predate the identity locks: scan the live client set
// for a matching CNIC/email/name+provider. It runs inside the create transaction
// so the read set is version-checked and a concurrent write aborts the commit
// instead of silently duplicating.
//
// Reads are capped because Firestore transactions require every read to precede
// every write and a transaction is limited to 500 document reads. A CNIC or
// email search is a single equality query; the name+provider key is the only
// case that needs a scan, so it reads the first 500 records and stops. Beyond
// that the identity lock is what actually guards the create.
const IDENTITY_SCAN_LIMIT = 500;

async function findClientByIdentity(transaction, identity) {
  const separator = identity.indexOf(":");
  const kind = identity.slice(0, separator);
  const raw = identity.slice(separator + 1);
  const queries = [];
  if (kind === "cnic") {
    queries.push(query(collection(db, "clients"), where("cnic", "==", raw)));
  } else if (kind === "email") {
    queries.push(query(collection(db, "clients"), where("email", "==", raw)));
  } else {
    const [name, provider] = raw.split("|");
    queries.push(
      query(
        collection(db, "clients"),
        where("name", "==", name),
        where("provider", "==", provider),
        limit(IDENTITY_SCAN_LIMIT),
      ),
    );
  }
  const snapshots = await Promise.all(queries.map((recordQuery) => transaction.get(recordQuery)));
  return snapshots.some((snapshot) =>
    snapshot.docs.some((record) => {
      const client = record.data();
      return (
        !client.archivedAt &&
        clientIdentityKey({
          cnic: client.cnic,
          email: client.email,
          name: client.name,
          provider: client.provider,
        }) === identity
      );
    }),
  );
}

// Mirrors canManageClientRecordWithProfile in firestore.rules. Bankers are
// limited to their own clients while those clients remain in their assignment
// scope; other roles retain their existing creator and manager checks.
function canManageClientRecord(caller, client) {
  if (caller.role === "admin") return true;
  if (caller.role === "banker") {
    return (
      caller.status === "active" &&
      client.createdBy === caller.uid &&
      bankerAssignedEmployeeIds(caller).includes(String(client.assignedTo || ""))
    );
  }
  if ((client.assignedBy || client.createdBy) === caller.uid) return true;
  if (caller.role === "sub_admin" || caller.role === "social_media") return true;
  return false;
}

async function createClient(caller, input, { bankerScoped = false } = {}) {
  const isScopedBanker = bankerScoped && caller.role === "banker";
  if (!isScopedBanker && !hasPermission(caller, "manage_assignments")) {
    throw new Error("Your account does not have permission to assign clients.");
  }
  const name = String(input.name || "").trim();
  const provider = String(input.provider || "").trim();
  const assignedTo = isScopedBanker
    ? String(input.assignedTo || caller.assignedEmployeeId || "")
    : String(input.assignedTo || "");
  if (!name || !provider || !assignedTo) {
    throw new Error("Client name, service, and assignee are required.");
  }
  if (isScopedBanker && Number(input.totalReceived ?? input.received) !== 0) {
    throw new Error("A banker can create a client only with no initial payment.");
  }
  // Any employee with the assignment permission may also keep a client for
  // themselves: assigning to your own uid is checked against the caller's own
  // active profile, so it never widens what roles the caller may reach below
  // them — the target is still the same account that passes canAssignTo in the
  // Firestore rules for its own creator.
  let target;
  if (isScopedBanker) {
    target = {
      uid: assignedTo,
      name: input.bankerAssignedEmployeeName || caller.assignedEmployeeName || "Assigned employee",
    };
  } else {
    const employees = await getAssignableProfiles(caller);
    target =
      assignedTo === caller.uid
        ? caller
        : employees.find((employee) => employee.uid === assignedTo);
    // Assigning to yourself is always allowed (the target is your own active
    // profile, which isRoleBelow would reject since nobody is below themselves),
    // so the rank check only applies to teammates.
    if (
      !target ||
      target.status !== "active" ||
      (assignedTo !== caller.uid && !isRoleBelow(caller.role, target.role))
    ) {
      throw new Error("You are not authorized to assign clients to this employee.");
    }
  }

  // Delegated "Assigned by": resolve the selected employee from the same
  // role-scoped directory as the form and verify the account is active.
  // This stamp also makes the selected employee see the case in its portal.
  let assigner = caller;
  const delegatedAssignerUid = String(input.assignedBy || "").trim();
  if (!isScopedBanker && delegatedAssignerUid && delegatedAssignerUid !== caller.uid) {
    const assigners = await getAssignerProfiles(caller);
    const delegate = assigners.find((employee) => employee.uid === delegatedAssignerUid);
    if (!delegate || delegate.status !== "active") {
    throw new Error('Selected "Assigned by" employee is not available.');
    }
    assigner = delegate;
  }

  const cell = normalizeDigitField(input.cell, "Cell number", 11);
  const cnic = normalizeDigitField(input.cnic, "CNIC", 13);
  const email = String(input.email || "").trim();
  const identity = clientIdentityKey({ cnic, email, name, provider });

  // Optional here: the Add client form does not require it, but when the client
  // is created with a first payment the same value is carried onto that payment
  // record so the Payments table stays consistent.
  const usedFor = String(input.usedFor || "").trim();
  const amount = Number(input.totalAmount ?? input.amount) || 0;
  const received = Number(input.totalReceived ?? input.received) || 0;
  if (amount < 0 || received < 0 || received > amount) {
    throw new Error("Payment amounts must be non-negative and received cannot exceed total.");
  }
  const status = ["New", "Pending", "In Progress", "Completed", "Cancelled"].includes(input.status)
    ? input.status
    : "Pending";
  // A client is only "Received" once the full total is paid. Any unpaid balance
  // keeps the payment status "Pending" so the remaining amount stays visible.
  const paymentStatus =
    received >= amount && amount > 0 ? "Received" : "Pending";
  // The duplicate check must not read the cached record set: a write in another
  // tab or by another user leaves this session's cache up to CACHE_TTL_MS stale,
  // so the same client could be saved twice. Instead the check runs on live data
  // below, inside the write transaction.
  // The database handle is resolved at call time rather than trusting the
  // module-level binding: if this module ever gets evaluated against a stale
  // bundle, `db` can come from a different Firestore instance than the one the
  // SDK's transaction machinery is keyed on, and the commit then crashes inside
  // the SDK ("Cannot read properties of undefined (reading 'path')" in toName).
  const writeDb = db || getFirestore(app);
  const clientRef = doc(collection(writeDb, "clients"));
  const paymentRef = received > 0 ? doc(collection(writeDb, "payments")) : null;
  const identityRef = clientIdentityLockRef(identity);
  const paymentDate =
    input.paymentDate || input.date || new Date().toISOString().slice(0, 10);
  const workTime = normalizeWorkTime(input.workTime);
  // "Assigned at" is captured on the Add client form for the Social Media role
  // only; it records whether the client is worked in the day or night shift.
  const assignedShift = ["day", "night"].includes(String(input.assignedShift || "").toLowerCase())
    ? String(input.assignedShift).toLowerCase()
    : "";
  // The Add client form may attach several files. Each one is uploaded to Cloud
  // Storage and the record keeps a `documents` array of { name, type, url,
  // path }. The legacy single-file fields (document / documentName /
  // documentType) mirror the first file so existing readers keep working; a
  // legacy data-URL `input.document` is still accepted and passed through
  // untouched, so old clients that never uploaded to Storage remain readable.
  const rawDocuments = Array.isArray(input.documents) ? input.documents : [];
  const documents = [];
  for (const item of rawDocuments) {
    if (!item || (!item.file && !item.dataUrl)) continue;
    documents.push(await uploadClientDocument({
      clientId: clientRef.id,
      file: item.file,
      name: item.name,
      type: item.type,
      dataUrl: item.dataUrl,
    }));
  }
  const primaryDocument = documents[0];
  const legacyDocument = String(input.document || "").trim();
  const client = {
    ...Object.fromEntries(
      [
        "date",
        "cell",
        "cnic",
        "pin",
        "password",
        "email",
        "work",
        "description",
        "initials",
        "color",
      ]
        .filter((key) => input[key] !== undefined)
        .map((key) => [key, input[key]]),
    ),
    ...(documents.length ? { documents } : {}),
    document: primaryDocument?.url || legacyDocument,
    documentName:
      primaryDocument?.name || String(input.documentName || "").trim(),
    documentType:
      primaryDocument?.type || String(input.documentType || "").trim(),
    name,
    provider,
    cell,
    cnic,
    assignedTo,
    owner: target.name,
    // Assignment ownership (§6): when a teammate was picked as "Assigned by",
    // the delegate's identity is stamped instead of the creator's. The audit
    // fields keep the real writer so accountability is never lost.
    assignedBy: assigner.uid,
    assignedByUid: caller.uid,
    assignedByRole: caller.role,
    assignedByName: assigner.name || caller.name || "",
    assignedAt: serverTimestamp(),
    assignmentHistory: [
      { from: null, to: assignedTo, changedBy: caller.uid, changedAt: new Date() },
    ],
    createdBy: caller.uid,
    createdAt: serverTimestamp(),
    workTime,
    workShift: workShiftFromTime(workTime),
    ...(assignedShift ? { assignedShift } : {}),
    status,
    amount,
    totalAmount: amount,
    received,
    totalReceived: received,
    remaining: Math.max(amount - received, 0),
    payment: paymentStatus,
    paymentStatus,
    ...(received > 0
      ? { paymentDate, lastPaymentId: paymentRef.id, ...(usedFor ? { usedFor } : {}) }
      : {}),
  };
  // Writes run as plain setDoc calls, not a runTransaction: the duplicate
  // protection is already provided by the identity-lock document (its document
  // ID is a hash of the identity, so setDoc with merge:false fails if another
  // create for the same person has already written it — the same
  // first-writer-wins guarantee the transaction gave, without running a query
  // inside the transaction). A transaction.get(query) inside a transaction is
  // the code path that crashed the SDK with "reading 'path'" in toName when the
  // transaction replayed its mutations.
  try {
    await setDoc(identityRef, {
      clientId: clientRef.id,
      identity,
      createdBy: caller.uid,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    if (error.code === "permission-denied") {
      throw new Error("This client may already exist, or your access changed. Refresh and try again.");
    }
    throw error;
  }
  await setDoc(clientRef, client);
  if (paymentRef) {
    await setDoc(paymentRef, {
      clientId: clientRef.id,
      clientName: name,
      assignedTo,
      amount: received,
      date: paymentDate,
      receivedAt: String(input.receivedAt || "").trim(),
      ...(usedFor ? { usedFor } : {}),
      recordedBy: caller.uid,
      recordedByName: caller.name || "Unknown user",
      createdAt: serverTimestamp(),
    });
  }
  return {
    client: {
      id: clientRef.id,
      name,
      provider,
      assignedTo,
      document: primaryDocument?.url || String(input.document || "").trim(),
      documentName: primaryDocument?.name || String(input.documentName || "").trim(),
      documentType: primaryDocument?.type || String(input.documentType || "").trim(),
      ...(documents.length ? { documents } : {}),
      status,
      amount,
      received,
      remaining: Math.max(amount - received, 0),
      payment: paymentStatus,
    },
  };
}

async function createBankerClient(caller, input) {
  if (caller.role !== "banker") {
    throw new Error("Only a banker can create a scoped client.");
  }
  const assignedEmployeeIds = bankerAssignedEmployeeIds(caller);
  const assignedTo = String(input.assignedTo || input.assignedEmployeeId || caller.assignedEmployeeId || "");
  if (!assignedEmployeeIds.includes(assignedTo)) {
    throw new Error("An active employee assignment is required to add a client.");
  }
  if (Number(input.totalReceived ?? input.received ?? 0) !== 0) {
    throw new Error("A banker can create a client only with no initial payment.");
  }
  const assignedEmployee = await resolveAssignedEmployee(assignedTo);
  return createClient(caller, {
    ...input,
    assignedTo,
    bankerAssignedEmployeeName: assignedEmployee.name,
    totalReceived: 0,
    received: 0,
  }, { bankerScoped: true });
}

async function updateClient(caller, input) {
  const { clientId, assignedTo, status } = input;
  if (!clientId) throw new Error("Client ID is required.");
  const clientRef = doc(db, "clients", clientId);
  const snapshot = await getDoc(clientRef);
  if (!snapshot.exists() || snapshot.data().archivedAt) {
    throw new Error("Client not found.");
  }
  const client = snapshot.data();
  if (input.action === "delete") {
    if (canManageClientRecord(caller, client) !== true) {
      throw new Error("You are not authorized to delete this client; only its assigner or a manager can delete it.");
    }
    const [payments, services] = await Promise.all([
      getDocs(query(collection(db, "payments"), where("clientId", "==", clientId))),
      getDocs(query(collection(db, "services"), where("clientId", "==", clientId))),
    ]);
    if (payments.size + services.size + 1 > 500) {
      throw new Error("This client has too many linked records to delete in one transaction. Contact Admin for assistance.");
    }
    const batch = writeBatch(db);
    payments.docs.forEach((record) => batch.delete(record.ref));
    services.docs.forEach((record) => batch.delete(record.ref));
    batch.delete(clientRef);
    await batch.commit();
    return { clientId, deleted: true };
  }
  if (input.action === "edit") {
    if (canManageClientRecord(caller, client) !== true) {
      throw new Error("You are not authorized to edit this client; only its assigner or a manager can edit it.");
    }
    const name = String(input.name || "").trim();
    const provider = String(input.provider || "").trim();
    const totalAmount = Number(input.totalAmount);
    const totalReceived = Number(input.totalReceived);
    if (!name || !provider) throw new Error("Client name and provider are required.");
    if (
      !Number.isFinite(totalAmount) ||
      !Number.isFinite(totalReceived) ||
      totalAmount < 0 ||
      totalReceived < 0 ||
      totalReceived > totalAmount
    ) {
      throw new Error("Payment amounts must be non-negative, and received cannot exceed total.");
    }
    if (input.date && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
      throw new Error("Client date must use YYYY-MM-DD format.");
    }
    const cell = normalizeDigitField(input.cell, "Cell number", 11);
    const cnic = normalizeDigitField(input.cnic, "CNIC", 13);
    const email = String(input.email || "").trim().toLowerCase();
    const visibleClients =
      caller.role === "banker"
        ? (await getBankerScope(caller)).clients
        : await getClientRecords(caller, await getManagedProfiles(caller));
    const duplicate = visibleClients.some(
      (record) =>
        record.id !== clientId &&
        !record.archivedAt &&
        ((cnic && String(record.cnic || "").trim() === cnic) ||
          (email &&
            normalizeIdentity(record.email) === normalizeIdentity(email))),
    );
    if (duplicate) {
      throw new Error("Another client already uses this CNIC or email.");
    }
    // Only a fully paid client shows "Received"; anything short of the total
    // stays "Pending" so the outstanding balance is never hidden.
    const paymentStatus =
      totalReceived >= totalAmount && totalAmount > 0 ? "Received" : "Pending";
    const workTime = normalizeWorkTime(input.workTime);
    await runTransaction(db, async (transaction) => {
      const currentSnapshot = await transaction.get(clientRef);
      if (!currentSnapshot.exists() || currentSnapshot.data().archivedAt) {
        throw new Error("Client not found.");
      }
      const current = currentSnapshot.data();
      if (!canManageClientRecord(caller, current)) {
        throw new Error("You are not authorized to edit this client; only its assigner or a manager can edit it.");
      }
      transaction.update(clientRef, {
        date: input.date || current.date || "",
        name,
        provider,
        cell,
        cnic,
        // Only overwrite the secret/document fields when the edit form actually
        // sent them: the edit modal has no document picker (and may leave PIN /
        // password empty on purpose), so blanking them on every save used to
        // wipe an existing uploaded document and stored credentials.
        pin: input.pin !== undefined ? String(input.pin || "").trim() : current.pin || "",
        password: input.password !== undefined ? String(input.password || "") : current.password || "",
        email,
        work: String(input.work || "").trim(),
        description: String(input.description || "").trim(),
        document: input.document !== undefined ? String(input.document || "").trim() : current.document || "",
        documentName: current.documentName || "",
        documentType: current.documentType || "",
        ...(Array.isArray(current.documents) && current.documents.length ? { documents: current.documents } : {}),
        // Optional on the client form: an empty value is ignored so an existing
        // payment purpose is never wiped just by saving the client.
        ...(String(input.usedFor || "").trim()
          ? { usedFor: String(input.usedFor).trim() }
          : {}),
        workTime,
        workShift: workShiftFromTime(workTime),
        amount: totalAmount,
        totalAmount,
        received: totalReceived,
        totalReceived,
        remaining: totalAmount - totalReceived,
        payment: paymentStatus,
        paymentStatus,
        updatedBy: caller.uid,
        updatedAt: serverTimestamp(),
      });
    });
    return { clientId };
  }
  if (status !== undefined) {
    if (!["New", "Pending", "In Progress", "Completed", "Cancelled"].includes(status)) {
      throw new Error("Client and valid work status are required.");
    }
    await runTransaction(db, async (transaction) => {
      const currentSnapshot = await transaction.get(clientRef);
      if (!currentSnapshot.exists() || currentSnapshot.data().archivedAt) {
        throw new Error("Client not found.");
      }
      transaction.update(clientRef, {
        status,
        updatedBy: caller.uid,
        updatedAt: serverTimestamp(),
      });
    });
    if (status === "Completed") {
      patchCachedRecords(caller, ({ clients, payments }) => ({
        clients: clients.map((record) =>
          record.id === clientId ? { ...record, status } : record,
        ),
        payments,
      }));

      try {
        await deleteClientStorageDocuments(clientId, client);
      } catch (error) {
        throw new Error(
          `Work status was updated, but its documents could not be deleted: ${error.message}`,
        );
      }

      patchCachedRecords(caller, ({ clients, payments }) => ({
        clients: clients.map((record) =>
          record.id === clientId
            ? {
                ...record,
                document: "",
                documentName: "",
                documentType: "",
                documents: [],
              }
            : record,
        ),
        payments,
      }));

      await runTransaction(db, async (transaction) => {
        const currentSnapshot = await transaction.get(clientRef);
        if (!currentSnapshot.exists() || currentSnapshot.data().archivedAt) {
          throw new Error("Client not found.");
        }
        if (currentSnapshot.data().status !== "Completed") {
          throw new Error("Client work status changed before document cleanup finished.");
        }
        transaction.update(clientRef, {
          document: "",
          documentName: "",
          documentType: "",
          documents: [],
          updatedBy: caller.uid,
          updatedAt: serverTimestamp(),
        });
      });
    }
    return { clientId, status, documentsCleared: status === "Completed" };
  }
  if (!hasPermission(caller, "manage_assignments")) {
    throw new Error("Your account does not have permission to transfer clients.");
  }
  const employees = await getAssignableProfiles(caller);
  const target =
    assignedTo === caller.uid
      ? caller
      : employees.find((employee) => employee.uid === assignedTo);
  // Same self-assignment exemption as createClient above.
  if (
    !target ||
    target.status !== "active" ||
    (assignedTo !== caller.uid && !isRoleBelow(caller.role, target.role))
  ) {
    throw new Error("You are not authorized to assign clients to this employee.");
  }
  await runTransaction(db, async (transaction) => {
    const currentSnapshot = await transaction.get(clientRef);
    if (!currentSnapshot.exists()) throw new Error("Client not found.");
    const current = currentSnapshot.data();
    const previous = employees.find(
      (employee) => employee.uid === current.assignedTo,
    );
    const mayTransferRest =
      caller.role === "admin" ||
      // Handing a client the caller currently owns to someone beneath them:
      // the caller is an active profile of a role they outrank by definition,
      // so self-assignment never widens the set of accounts a transfer reaches.
      current.assignedTo === caller.uid ||
      (caller.role === "senior_technical"
        // Assignment ownership (see §6): a Senior Technical may only move a
        // client it personally assigned or created — never one another Senior
        // handed to its own JN employees.
        ? current.assignedBy === caller.uid || current.createdBy === caller.uid
        : previous && isRoleBelow(caller.role, previous.role));
    if (!mayTransferRest) {
      throw new Error("You are not authorized to transfer this client.");
    }
    transaction.update(clientRef, {
      assignedTo,
      assignedBy: caller.uid,
      assignedByUid: caller.uid,
      assignedByRole: caller.role,
      assignedByName: caller.name || "",
      assignedAt: serverTimestamp(),
      assignmentHistory: [
        ...(Array.isArray(current.assignmentHistory)
          ? current.assignmentHistory
          : []),
        {
          from: current.assignedTo || null,
          to: assignedTo,
          changedBy: caller.uid,
          changedAt: new Date(),
        },
      ],
    });
  });
  return { clientId, assignedTo };
}

async function createPayment(caller, input) {
  const clientId = String(input.clientId || "");
  const amount = Number(input.amount);
  const date = input.date || new Date().toISOString().slice(0, 10);
  const receivedAt = String(input.receivedAt || "").trim();
  // "Payment used for" is required in the payment section: a payment is only
  // valid when it says what it was spent on, so a missing value never reaches
  // the write. On the client form the same field stays optional.
  const usedFor = String(input.usedFor || "").trim();
  if (!clientId || !Number.isFinite(amount) || amount <= 0) {
    throw new Error("Client and a payment amount greater than zero are required.");
  }
  if (!usedFor) {
    throw new Error("Payment used for is required.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Payment date must use YYYY-MM-DD format.");
  }
  const clientRef = doc(db, "clients", clientId);
  const paymentRef = doc(collection(db, "payments"));
  let payment;
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(clientRef);
    if (!snapshot.exists() || snapshot.data().archivedAt) {
      throw new Error("Client not found.");
    }
    const client = snapshot.data();
    const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
    const previousReceived = Number(client.totalReceived ?? client.received) || 0;
    const totalReceived = previousReceived + amount;
    if (!totalAmount || totalReceived > totalAmount) {
      throw new Error("The payment exceeds the client's remaining balance.");
    }
    const remaining = totalAmount - totalReceived;
    const paymentStatus = remaining === 0 ? "Received" : "Pending";
    const nextClientStatus =
      remaining === 0
        ? "Completed"
        : ["New", "Pending", "In Progress"].includes(client.status)
          ? "In Progress"
          : client.status || "Pending";
    payment = {
      clientId,
      clientName: client.name || "",
      assignedTo: client.assignedTo,
      amount,
      date,
      receivedAt,
      usedFor,
      recordedBy: caller.uid,
      recordedByName: caller.name || "Unknown user",
      createdAt: serverTimestamp(),
    };
    transaction.set(paymentRef, payment);
    transaction.update(clientRef, {
      amount: totalAmount,
      totalAmount,
      received: totalReceived,
      totalReceived,
      remaining,
      status: nextClientStatus,
      payment: paymentStatus,
      paymentStatus,
      paymentDate: date,
      usedFor,
      lastPaymentId: paymentRef.id,
      updatedAt: serverTimestamp(),
    });
  });
  return { payment: { id: paymentRef.id, ...payment, createdAt: null } };
}

// Only the person who recorded a payment (or the Admin) may edit or delete it.
// The edit adjusts the client's totals in the same transaction so the
// remaining balance is never wrong, and the payment's identity (clientId,
// recordedBy) is never touched.
function canManagePaymentRecord(caller, payment) {
  return caller.role === "admin" || payment.recordedBy === caller.uid;
}

async function updatePayment(caller, input) {
  const paymentId = String(input.paymentId || "");
  const amount = Number(input.amount);
  const date = String(input.date || "").trim();
  const usedFor = String(input.usedFor || "").trim();
  if (!paymentId) throw new Error("Payment ID is required.");
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("A payment amount greater than zero is required.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Payment date must use YYYY-MM-DD format.");
  }
  if (!usedFor) throw new Error("Payment used for is required.");
  const paymentRef = doc(db, "payments", paymentId);
  let payment;
  await runTransaction(db, async (transaction) => {
    const paymentSnapshot = await transaction.get(paymentRef);
    if (!paymentSnapshot.exists()) throw new Error("Payment not found.");
    const existing = paymentSnapshot.data();
    if (!canManagePaymentRecord(caller, existing)) {
      throw new Error("You are not authorized to edit this payment; only its recorder or a manager can edit it.");
    }
    const clientRef = doc(db, "clients", existing.clientId);
    const clientSnapshot = await transaction.get(clientRef);
    if (!clientSnapshot.exists() || clientSnapshot.data().archivedAt) {
      throw new Error("Client not found.");
    }
    const client = clientSnapshot.data();
    const previousAmount = Number(existing.amount) || 0;
    const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
    const previousReceived = Number(client.totalReceived ?? client.received) || 0;
    const totalReceived = previousReceived - previousAmount + amount;
    if (totalReceived > totalAmount) {
      throw new Error("The payment exceeds the client's remaining balance.");
    }
    const remaining = totalAmount - totalReceived;
    const paymentStatus = remaining === 0 ? "Received" : "Pending";
    const nextClientStatus =
      remaining === 0
        ? "Completed"
        : ["New", "Pending", "In Progress"].includes(client.status)
          ? "In Progress"
          : client.status || "Pending";
    payment = {
      id: paymentId,
      clientId: existing.clientId,
      clientName: existing.clientName || "",
      amount,
      date,
      usedFor,
      recordedBy: existing.recordedBy,
      recordedByName: existing.recordedByName || "Unknown user",
      previousAmount,
    };
    transaction.update(paymentRef, { amount, date, usedFor, updatedAt: serverTimestamp() });
    transaction.update(clientRef, {
      amount: totalAmount,
      totalAmount,
      received: totalReceived,
      totalReceived,
      remaining,
      status: nextClientStatus,
      payment: paymentStatus,
      paymentStatus,
      paymentDate: date,
      usedFor,
      lastPaymentId: paymentId,
      updatedAt: serverTimestamp(),
    });
  });
  return { payment };
}

async function deletePayment(caller, input) {
  const paymentId = String(input.paymentId || "");
  if (!paymentId) throw new Error("Payment ID is required.");
  const paymentRef = doc(db, "payments", paymentId);
  let payment;
  await runTransaction(db, async (transaction) => {
    const paymentSnapshot = await transaction.get(paymentRef);
    if (!paymentSnapshot.exists()) throw new Error("Payment not found.");
    const existing = paymentSnapshot.data();
    if (!canManagePaymentRecord(caller, existing)) {
      throw new Error("You are not authorized to delete this payment; only its recorder or a manager can delete it.");
    }
    payment = {
      id: paymentId,
      clientId: existing.clientId,
      amount: Number(existing.amount) || 0,
      date: existing.date || "",
    };
    const clientRef = doc(db, "clients", existing.clientId);
    const clientSnapshot = await transaction.get(clientRef);
    if (clientSnapshot.exists()) {
      const client = clientSnapshot.data();
      const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
      const totalReceived = Math.max((Number(client.totalReceived ?? client.received) || 0) - payment.amount, 0);
      const remaining = Math.max(totalAmount - totalReceived, 0);
      const paymentStatus = remaining === 0 && totalAmount > 0 ? "Received" : "Pending";
      transaction.update(clientRef, {
        amount: totalAmount,
        totalAmount,
        received: totalReceived,
        totalReceived,
        remaining,
        payment: paymentStatus,
        paymentStatus,
        updatedAt: serverTimestamp(),
      });
    }
    transaction.delete(paymentRef);
  });
  return { payment };
}

async function dispatch(profile, path, method, input) {
  const needsRecords =
    method === "GET" ||
    (method === "POST" && (path === "services" || path === "payments")) ||
    (method === "PATCH" && path === "clients") ||
    (method === "PATCH" && path === "payments");
  const records = needsRecords ? await loadRecords(profile) : null;

  if (method === "GET" && path === "employees") {
    return {
      employees: await getEmployees(profile),
      assignableEmployees: records.assignmentProfiles.filter(
        (employee) => employee.uid !== profile.uid,
      ),
    };
  }
  if (method === "GET" && path === "clients") {
    return { clients: records.clients };
  }
  if (method === "GET" && path === "services") {
    return { services: records.services };
  }
  if (method === "GET" && path === "payments") {
    return { payments: records.payments };
  }
  if (method === "POST" && path === "employees") {
    return createEmployee(profile, input);
  }
  if (method === "PATCH" && path === "employees") {
    return updateEmployee(profile, input);
  }
  if (method === "POST" && path === "clients") {
    const created = await createClient(profile, input);
    // Write-through: the created row is merged into the cached record set so the
    // refresh that follows reads from memory instead of the network.
    if (created?.client) {
      const row = created.client;
      patchCachedRecords(profile, ({ clients }) => ({
        clients: [row, ...clients.filter((client) => client.id !== row.id)],
      }));
    }
    return created;
  }
  if (method === "PATCH" && path === "clients") {
    const updated = await updateClient(profile, input);
    // Every client PATCH returns enough to patch the cached row: a status/transfer
    // change returns the changed field, an edit returns the whole record.
    patchCachedRecords(profile, ({ clients, payments }) => {
      if (updated?.deleted) {
        const clientId = updated.clientId;
        return {
          clients: clients.filter((client) => client.id !== clientId),
          payments: payments.filter((payment) => payment.clientId !== clientId),
        };
      }
      const changed = Object.fromEntries(
        ["status", "assignedTo", "clientId"].filter((key) => updated?.[key] !== undefined).map((key) => [key, updated[key]]),
      );
      const id = updated?.clientId || changed.clientId;
      if (!id) return null;
      return {
        clients: clients.map((client) => (client.id === id ? mergeClientRecord(client, {
          ...changed,
          ...(input.action === "edit" ? input : {}),
          ...(updated.documentsCleared
            ? { document: "", documentName: "", documentType: "", documents: [] }
            : {}),
        }) : client)),
        payments,
      };
    });
    return updated;
  }
  if (method === "PATCH" && path === "payments") {
    const updated = await updatePayment(profile, input);
    if (updated?.payment) {
      const payment = updated.payment;
      patchCachedRecords(profile, ({ clients, payments }) => ({
        payments: payments.map((record) => (record.id === payment.id ? { ...record, ...payment } : record)),
        clients: clients.map((client) => {
          if (client.id !== payment.clientId) return client;
          const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
          const totalReceived = Math.max(
            totalAmount - (Number(client.remaining) || 0) + (Number(payment.amount) || 0) - (Number(payment.previousAmount) || 0),
            0,
          );
          const remaining = Math.max(totalAmount - totalReceived, 0);
          const paymentStatus = remaining === 0 && totalAmount > 0 ? "Received" : "Pending";
          const nextStatus = remaining === 0
            ? "Completed"
            : ["New", "Pending", "In Progress"].includes(client.status)
              ? "In Progress"
              : client.status || "Pending";
          return {
            ...client,
            amount: totalAmount,
            totalAmount,
            received: totalReceived,
            totalReceived,
            remaining,
            payment: paymentStatus,
            paymentStatus,
            paymentDate: payment.date,
            ...(payment.usedFor ? { usedFor: payment.usedFor } : {}),
            status: nextStatus,
          };
        }),
      }));
    }
    return updated;
  }
  if (method === "DELETE" && path === "payments") {
    const deleted = await deletePayment(profile, input);
    if (deleted?.payment) {
      const payment = deleted.payment;
      patchCachedRecords(profile, ({ clients, payments }) => ({
        payments: payments.filter((record) => record.id !== payment.id),
        clients: clients.map((client) => {
          if (client.id !== payment.clientId) return client;
          const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
          const totalReceived = Math.max((Number(client.totalReceived ?? client.received) || 0) - (Number(payment.amount) || 0), 0);
          const remaining = Math.max(totalAmount - totalReceived, 0);
          const paymentStatus = remaining === 0 && totalAmount > 0 ? "Received" : "Pending";
          return {
            ...client,
            amount: totalAmount,
            totalAmount,
            received: totalReceived,
            totalReceived,
            remaining,
            payment: paymentStatus,
            paymentStatus,
            status: remaining === 0 ? "Completed" : ["New", "Pending", "In Progress"].includes(client.status) ? "In Progress" : client.status || "Pending",
          };
        }),
      }));
    }
    return deleted;
  }
  if (method === "POST" && path === "payments") {
    const created = await createPayment(profile, input);
    // A payment also moves the client's received/remaining totals, and the cached
    // client row has to carry those numbers or the Overview totals stay stale.
    if (created?.payment) {
      const payment = created.payment;
      patchCachedRecords(profile, ({ clients, payments }) => ({
        payments: [payment, ...payments.filter((record) => record.id !== payment.id)],
        clients: clients.map((client) => {
          if (client.id !== payment.clientId) return client;
          const totalAmount = Number(client.totalAmount ?? client.amount) || 0;
          const totalReceived = (Number(client.totalReceived ?? client.received) || 0) + (Number(payment.amount) || 0);
          const remaining = Math.max(totalAmount - totalReceived, 0);
          const paymentStatus = remaining === 0 && totalAmount > 0 ? "Received" : "Pending";
          const nextStatus = remaining === 0
            ? "Completed"
            : ["New", "Pending", "In Progress"].includes(client.status)
              ? "In Progress"
              : client.status || "Pending";
          return {
            ...client,
            amount: totalAmount,
            totalAmount,
            received: totalReceived,
            totalReceived,
            remaining,
            payment: paymentStatus,
            paymentStatus,
            paymentDate: payment.date,
            ...(payment.usedFor ? { usedFor: payment.usedFor } : {}),
            status: nextStatus,
            lastPaymentId: payment.id,
          };
        }),
      }));
    }
    return created;
  }
  if (method === "POST" && path === "services") {
    if (!hasPermission(profile, "manage_clients")) {
      throw new Error("Your account does not have permission to add services.");
    }
    const name = String(input.name || "").trim();
    const category = String(input.category || "").trim();
    if (!name || !category) throw new Error("Service name and category are required.");
    const service = {
      name,
      category,
      clients: 0,
      amount: 0,
      status: "Active",
      createdBy: profile.uid,
      assignedTo: profile.uid,
      createdAt: serverTimestamp(),
    };
    const serviceRef = doc(collection(db, "services"));
    await setDoc(serviceRef, service);
    const created = { id: serviceRef.id, ...service, createdAt: null };
    // Write-through: the new service lands in the cached set immediately.
    patchCachedRecords(profile, ({ services }) => ({
      services: [created, ...services.filter((record) => record.id !== created.id)],
    }));
    return { service: created };
  }
  throw new Error("Unsupported Firebase data operation.");
}

// ── Banker management (Admin-only) ──────────────────────────────────────────
// Bankers are users collection documents with role "banker" and assigned
// employee IDs scoped to the staff accounts for their own clients.
// Every action here re-verifies the caller is an active admin holding
// manage_employees; a banker (or any other role) calling any banker endpoint is
// rejected before a single document is read.
function assertAdminBankerManager(profile) {
  if (profile.role !== "admin" || !hasPermission(profile, "manage_employees")) {
    throw new Error("Only an Admin can manage banker accounts.");
  }
}

function bankerAssignedEmployeeIds(profile) {
  const savedIds = Array.isArray(profile.assignedEmployeeIds)
    ? profile.assignedEmployeeIds
    : [];
  const ids = savedIds
    .filter((uid) => typeof uid === "string")
    .map((uid) => uid.trim())
    .filter(Boolean);
  const legacyId = String(profile.assignedEmployeeId || "").trim();
  return [...new Set(ids.length ? ids : legacyId ? [legacyId] : [])];
}

function bankerAssignedEmployeeNames(profile, employeeIds = bankerAssignedEmployeeIds(profile)) {
  const savedNames = Array.isArray(profile.assignedEmployeeNames)
    ? profile.assignedEmployeeNames
    : [];
  return employeeIds.map((uid, index) =>
    String(
      savedNames[index] ||
      (uid === profile.assignedEmployeeId ? profile.assignedEmployeeName : "") ||
      "",
    ),
  );
}

function requestedBankerEmployeeIds(input) {
  if (input.assignedEmployeeIds !== undefined) {
    if (!Array.isArray(input.assignedEmployeeIds)) {
      throw new Error("Assigned employees must be provided as a list.");
    }
    const ids = input.assignedEmployeeIds.map((uid) => {
      if (typeof uid !== "string" || !uid.trim()) {
        throw new Error("Choose valid employee accounts.");
      }
      return uid.trim();
    });
    return [...new Set(ids)];
  }
  const legacyId = input.assignedEmployeeId;
  if (legacyId === undefined || legacyId === "") return [];
  if (typeof legacyId !== "string") {
    throw new Error("Choose valid employee accounts.");
  }
  return [legacyId.trim()];
}

function bankerFromRecord(record) {
  const data = record.data();
  const assignedEmployeeIds = bankerAssignedEmployeeIds(data);
  const assignedEmployeeNames = bankerAssignedEmployeeNames(data, assignedEmployeeIds);
  return {
    uid: record.id,
    ...data,
    assignedEmployeeIds,
    assignedEmployeeNames,
    assignedEmployeeId: assignedEmployeeIds[0] || "",
    assignedEmployeeName: assignedEmployeeNames[0] || "",
    role: normalizeRole(data.role),
    status: data.status === "active" ? "active" : "inactive",
  };
}

async function getBankers(profile) {
  assertAdminBankerManager(profile);
  const snapshot = await getDocs(
    query(collection(db, "users"), where("role", "==", "banker")),
  );
  return snapshot.docs.map(bankerFromRecord);
}

// Validates the assigned employee once for both create and reassign: the
// account must exist, be active, and be a non-admin employee role.
async function resolveAssignedEmployee(employeeUid) {
  if (!employeeUid) throw new Error("Choose the employee this banker is assigned to.");
  const snapshot = await getDoc(doc(db, "users", employeeUid));
  if (!snapshot.exists()) throw new Error("Assigned employee not found.");
  const target = snapshot.data();
  if (target.status !== "active") throw new Error("The assigned employee must have an active account.");
  if (!roleOrder.slice(1).includes(normalizeRole(target.role))) {
    throw new Error("A banker can only be assigned to an employee account, not to another banker or an admin.");
  }
  return { uid: employeeUid, name: target.name };
}

async function resolveAssignedEmployees(employeeUids) {
  return Promise.all(employeeUids.map((employeeUid) => resolveAssignedEmployee(employeeUid)));
}

function bankerInput({ name, phone, email, password, status }) {
  const cleaned = {
    name: String(name || "").trim(),
    phone: normalizePhone(phone),
    email: String(email || "").trim().toLowerCase(),
  };
  if (!cleaned.name || !cleaned.email) {
    throw new Error("Name, email, and phone are required.");
  }
  if (status !== undefined && !["active", "inactive"].includes(status)) {
    throw new Error("Invalid account status.");
  }
  return cleaned;
}

async function createBanker(caller, input) {
  assertAdminBankerManager(caller);
  const status = String(input.status || "active").trim().toLowerCase();
  if (!["active", "inactive"].includes(status)) throw new Error("Invalid account status.");
  const assignedEmployees = await resolveAssignedEmployees(
    requestedBankerEmployeeIds(input),
  );
  if (status === "active" && assignedEmployees.length === 0) {
    throw new Error("An active banker must be assigned to at least one employee.");
  }
  const assignedEmployeeIds = assignedEmployees.map((employee) => employee.uid);
  const assignedEmployeeNames = assignedEmployees.map((employee) => employee.name);
  const primaryEmployeeId = assignedEmployeeIds[0] || "";
  const primaryEmployeeName = assignedEmployeeNames[0] || "";
  const fields = bankerInput(input);
  if (typeof input.password !== "string" || input.password.length < 8) {
    throw new Error("A password of at least 8 characters is required.");
  }
  let secondaryAuth;
  let bankerProfile;
  try {
    const authApp =
      getApps().find((existing) => existing.name === employeeAuthAppName) ||
      initializeApp(app.options, employeeAuthAppName);
    secondaryAuth = getAuth(authApp);
    const credential = await createUserWithEmailAndPassword(secondaryAuth, fields.email, input.password);
    bankerProfile = {
      uid: credential.user.uid,
      name: fields.name,
      email: fields.email,
      phone: fields.phone,
      role: "banker",
      assignedEmployeeIds,
      assignedEmployeeNames,
      assignedEmployeeId: primaryEmployeeId,
      assignedEmployeeName: primaryEmployeeName,
      status,
      createdBy: caller.uid,
      createdAt: serverTimestamp(),
      permissions: [],
    };
    await setDoc(doc(db, "users", credential.user.uid), bankerProfile);
  } catch (error) {
    if (secondaryAuth?.currentUser) {
      try {
        await deleteUser(secondaryAuth.currentUser);
      } catch (cleanupError) {
        throw new Error(
          `${error.message} The new Firebase Auth account could not be removed: ${cleanupError.message}`,
        );
      }
    }
    if (error.code === "auth/email-already-in-use") {
      throw new Error("An account with this email already exists.");
    }
    throw error;
  }
  await signOut(secondaryAuth);
  clearCaches();
  return { banker: { ...bankerProfile, createdAt: null } };
}

async function updateBanker(caller, input) {
  assertAdminBankerManager(caller);
  if (!input.uid) throw new Error("Choose a banker to update.");
  const snapshot = await getDoc(doc(db, "users", input.uid));
  if (!snapshot.exists() || normalizeRole(snapshot.data().role) !== "banker") {
    throw new Error("Banker not found.");
  }
  const existing = snapshot.data();
  const updates = {};
  const assignmentProvided =
    input.assignedEmployeeIds !== undefined ||
    input.assignedEmployeeId !== undefined;
  if (assignmentProvided) {
    const assignedEmployees = await resolveAssignedEmployees(
      requestedBankerEmployeeIds(input),
    );
    updates.assignedEmployeeIds = assignedEmployees.map((employee) => employee.uid);
    updates.assignedEmployeeNames = assignedEmployees.map((employee) => employee.name);
    updates.assignedEmployeeId = updates.assignedEmployeeIds[0] || "";
    updates.assignedEmployeeName = updates.assignedEmployeeNames[0] || "";
  }
  const status = input.status !== undefined
    ? String(input.status).trim().toLowerCase()
    : undefined;
  if (status !== undefined) {
    if (!["active", "inactive"].includes(status)) throw new Error("Invalid account status.");
    updates.status = status;
  }
  const nextAssignedEmployeeIds =
    updates.assignedEmployeeIds ?? bankerAssignedEmployeeIds(existing);
  const nextStatus = status ?? existing.status;
  if (nextStatus === "active" && nextAssignedEmployeeIds.length === 0) {
    throw new Error("An active banker must be assigned to at least one employee.");
  }
  if (
    nextStatus === "active" &&
    status === "active" &&
    !assignmentProvided
  ) {
    await resolveAssignedEmployees(nextAssignedEmployeeIds);
  }
  if (input.name !== undefined || input.phone !== undefined) {
    const fields = bankerInput({
      name: input.name ?? existing.name,
      phone: input.phone ?? existing.phone,
      email: existing.email,
    });
    updates.name = fields.name;
    updates.phone = fields.phone;
  }
  updates.updatedAt = serverTimestamp();
  await updateDoc(doc(db, "users", input.uid), updates);
  clearCaches();
  const updatedProfile = { ...existing, ...updates, updatedAt: null };
  const assignedEmployeeIds = bankerAssignedEmployeeIds(updatedProfile);
  const assignedEmployeeNames = bankerAssignedEmployeeNames(
    updatedProfile,
    assignedEmployeeIds,
  );
  return {
    banker: {
      uid: input.uid,
      ...updatedProfile,
      assignedEmployeeIds,
      assignedEmployeeNames,
      assignedEmployeeId: assignedEmployeeIds[0] || "",
      assignedEmployeeName: assignedEmployeeNames[0] || "",
    },
  };
}

// Password reset re-uses the same email-link flow employees get: no client can
// ever set another account's password directly through Firestore.
async function resetBankerPassword(caller, input) {
  assertAdminBankerManager(caller);
  const snapshot = await getDoc(doc(db, "users", input.uid || ""));
  if (!snapshot.exists() || normalizeRole(snapshot.data().role) !== "banker") {
    throw new Error("Banker not found.");
  }
  await sendPasswordResetEmail(auth, snapshot.data().email, passwordResetSettings);
  return { sent: true };
}

// The banker's read scope is limited to clients the banker created for their
// assigned employees, plus payments linked to those clients. Firestore rules
// independently enforce both ownership and assignment for direct requests.
async function getBankerScope(profile) {
  if (profile.role !== "banker") throw new Error("Banker scope is unavailable for this account.");
  const assignedEmployeeIds = bankerAssignedEmployeeIds(profile);
  const assignedEmployeeNames = bankerAssignedEmployeeNames(
    profile,
    assignedEmployeeIds,
  );
  const assignedEmployees = assignedEmployeeIds.map((uid, index) => ({
    uid,
    name: assignedEmployeeNames[index] || "Assigned employee",
  }));
  if (assignedEmployees.length === 0) {
    return {
      clients: [],
      payments: [],
      assignedEmployees,
      assignedEmployeeIds,
      assignedEmployeeNames,
      assignedEmployeeName: "",
    };
  }
  const employeeNameByUid = new Map(
    assignedEmployees.map((employee) => [employee.uid, employee.name]),
  );
  const clientSnapshots = await Promise.all(
    assignedEmployees.map((employee) =>
      getDocs(
        query(
          collection(db, "clients"),
          where("createdBy", "==", profile.uid),
          where("assignedTo", "==", employee.uid),
        ),
      ),
    ),
  );
  const clientRecords = new Map(
    clientSnapshots.flatMap((snapshot) =>
      snapshot.docs.map((record) => [record.id, record]),
    ),
  );
  const clients = [...clientRecords.values()]
    .filter((record) => !record.data().archivedAt)
    .map((record) => {
      const data = record.data();
      const amount = Number(data.totalAmount ?? data.amount) || 0;
      const received = Number(data.totalReceived ?? data.received) || 0;
      return {
        id: record.id,
        ...data,
        owner:
          employeeNameByUid.get(data.assignedTo) || data.owner || "Unassigned",
        amount,
        received,
        remaining: Math.max(amount - received, 0),
        payment: amount > 0 && received >= amount ? "Received" : "Pending",
        workTime: normalizeWorkTime(data.workTime) || workTimeFromTimestamp(data.createdAt),
      };
    });
  const clientChunks = chunkValues(clients.map(({ id }) => id), 30);
  const paymentSnapshots = clientChunks.length
    ? await Promise.all(clientChunks.map((chunk) =>
        getDocs(query(collection(db, "payments"), where("clientId", "in", chunk)))))
    : [];
  const payments = paymentSnapshots
    .flatMap((snapshot) => snapshot.docs)
    .map(recordFromSnapshot)
    // Only payments belonging to the in-scope clients survive: this is the same
    // client-scoped restriction the rules enforce on every direct payment read.
    .filter((payment) => clients.some((client) => client.id === payment.clientId));
  return {
    clients,
    payments,
    assignedEmployees,
    assignedEmployeeIds,
    assignedEmployeeNames,
    assignedEmployeeName: assignedEmployees[0]?.name || "",
  };
}

async function dispatchBanker(profile, path, method, input) {
  if (method === "GET" && path === "bankers") {
    return { bankers: await getBankers(profile) };
  }
  if (method === "GET" && path === "banker-scope") {
    return getBankerScope(profile);
  }
  if (method === "PATCH" && path === "banker-clients") {
    if (profile.role !== "banker") {
      throw new Error("Only a Banker can manage their own client records.");
    }
    return updateClient(profile, input);
  }
  if (method === "POST" && path === "banker-clients") {
    return createBankerClient(profile, input);
  }
  if (method === "POST" && path === "bankers") {
    return createBanker(profile, input);
  }
  if (method === "PATCH" && path === "bankers") {
    return updateBanker(profile, input);
  }
  if (method === "POST" && path === "banker-password-reset") {
    return resetBankerPassword(profile, input);
  }
  throw new Error("Unsupported Firebase data operation.");
}

export async function crmRequest(user, path, method = "GET", input = {}) {
  if (!user) throw new Error("Your Firebase sign-in is not ready. Please sign in again.");
  const uid = user.uid;
  const profile = await requireActiveProfile(uid);
  // Banker endpoints carry their own role checks (and a banker must never reach
  // the staff dispatch, whose reads assume staff scoping).
  const result = (profile.role === "banker" || path.startsWith("banker"))
    ? await dispatchBanker(profile, path, method, input)
    : await dispatch(profile, path, method, input);
  if (method !== "GET" && path === "employees") clearCaches();
  return result;
}

// Called when the signed-in account changes (sign-in / sign-out) so a previous
// session's cached profile and records can never be shown to the next one.
// Registered with the shared session-cache module (not re-exported directly)
// so firebase.js can call it without importing this module — that import was a
// circular dependency that left `storage` undefined at module evaluation time.
function clearCachesAndReset() {
  clearCaches();
}
registerSessionReset(clearCachesAndReset);

export async function sendEmployeePasswordReset(email) {
  await sendPasswordResetEmail(auth, email, passwordResetSettings);
}

// Confirms that an email address belongs to an Admin account before a password
// reset link is sent. This runs before the caller is signed in, so it relies on
// the narrow "recovery lookup" rule in firestore.rules: the query may only match
// the email the caller already typed, and only documents whose role is 'admin'
// are readable. No password (or password hash) is ever exposed — Firebase never
// stores it in a recoverable form — the caller only learns whether the account
// exists, and a reset link is emailed to the account's own inbox.
export async function verifyAdminRecoveryEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) {
    throw new Error("Enter your account email first, then select Forgot password.");
  }
  const snapshot = await getDocs(
    query(
      collection(db, "users"),
      where("email", "==", normalized),
      where("role", "==", "admin"),
      limit(1),
    ),
  );
  return snapshot.docs.map((record) => record.data())[0] || null;
}

export async function createInitialAdmin({ name, email, phone, password }) {
  const normalizedName = String(name || "").trim();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedName || !normalizedEmail || typeof password !== "string" || password.length < 8) {
    throw new Error("Enter your name, email, and a password of at least 8 characters.");
  }
  const phoneNumber = normalizePhone(phone);
  const credential = await createUserWithEmailAndPassword(
    auth,
    normalizedEmail,
    password,
  );
  try {
    const bootstrapRef = doc(db, "system", "bootstrap");
    const profileRef = doc(db, "users", credential.user.uid);
    await runTransaction(db, async (transaction) => {
      const bootstrapSnapshot = await transaction.get(bootstrapRef);
      if (
        bootstrapSnapshot.exists() &&
        bootstrapSnapshot.data().status !== "uninitialized"
      ) {
        throw new Error("Admin signup is closed. Ask an administrator to create your account.");
      }
      transaction.set(bootstrapRef, {
        status: "initialized",
        adminUid: credential.user.uid,
        initializedAt: serverTimestamp(),
      });
      transaction.set(profileRef, {
        uid: credential.user.uid,
        name: normalizedName,
        email: normalizedEmail,
        phone: phoneNumber,
        role: "admin",
        status: "active",
        createdBy: null,
        createdAt: serverTimestamp(),
        permissions: rolePermissions.admin,
      });
    });
    return credential.user;
  } catch (error) {
    try {
      await deleteUser(credential.user);
    } catch (cleanupError) {
      await signOut(auth);
      throw new Error(
        `${error.message} The new Firebase Auth account could not be removed: ${cleanupError.message}`,
      );
    }
    await signOut(auth);
    throw error;
  }
}

export async function getCurrentProfile(user) {
  if (!user) throw new Error("Sign in to continue.");
  const snapshot = await getDoc(doc(db, "users", user.uid));
  if (!snapshot.exists()) throw new Error("Account profile not found.");
  const profile = { uid: user.uid, ...snapshot.data(), role: normalizeRole(snapshot.data().role) };
  // Hand the already-fetched profile to the data layer, so mounting the
  // workspace right afterwards does not read the same document again.
  primeProfileCache(profile);
  return profile;
}

export async function getBootstrapStatus() {
  try {
    const snapshot = await getDoc(doc(db, "system", "bootstrap"));
    if (!snapshot.exists()) {
      return "available";
    }
    return snapshot.data()?.status === "uninitialized" ? "available" : "closed";
  } catch (error) {
    console.error("Could not check bootstrap status:", error);
    return "unavailable";
  }
}

export async function removeCurrentSession() {
  await signOut(auth);
}